(() => {
  const svg = d3.select('#svg');
  const tooltip = d3.select('#tooltip');
  const breadcrumb = d3.select('#breadcrumb');
  const status = d3.select('#status');

  const elMaxDepth = document.getElementById('maxDepth');
  const elMinPercent = document.getElementById('minPercent');
  const elMinPercentLabel = document.getElementById('minPercentLabel');
  const elColorBy = document.getElementById('colorBy');
  const elPalette = document.getElementById('palette');
  const elViewMode = document.getElementById('viewMode');

  let rawData = null;      // JSON root from jsonify.py
  let allocatedRoot = null; // allocated/scaled tree
  let currentRoot = null;  // zoom root
  let programTotal = 0;
  let uidIndex = new Map();

  // --- gprof profile.txt parser (client-side) ---
  // Produces the same JSON schema as jsonify.py: { name, total_seconds, children:[ { name, total_seconds, self_seconds, children_seconds, percent, calls, children: [...] } ] }
  function parseGprofText(text){
    const lines = text.split(/\r?\n/);

    function parseTotalSeconds(){
      for (const ln of lines){
        let m = ln.match(/for\s+([0-9]+(?:\.[0-9]+)?)\s+seconds/);
        if (m) return parseFloat(m[1]);
        let m2 = ln.match(/of\s+([0-9]+(?:\.[0-9]+)?)\s+seconds/);
        if (m2) return parseFloat(m2[1]);
      }
      return 0.0;
    }

    function stripTrailingIndex(s){
      const m = s.match(/\s*\[(\d+)\]\s*$/);
      if (m){
        const name = s.slice(0, m.index).trim();
        return { name, idx: parseInt(m[1], 10) };
      }
      return { name: s.trim(), idx: null };
    }

    function cleanLeadingArtifacts(s){
      let name = s.trim();
      name = name.replace(/^\+\d+\s+/, '');
      name = name.replace(/^\d+\/\d+\s+/, '');
      return name.trim();
    }

    // Parse "Call graph" section akin to jsonify.py
    function parseCallGraph(){
      const nodes = new Map(); // idx -> node
      let start = -1;
      for (let i=0;i<lines.length;i++){
        if (lines[i].trim().startsWith('Call graph')){ start = i; break; }
      }
      if (start < 0) return nodes;
      let i = start;
      while (i < lines.length && !lines[i].trim().startsWith('index % time')) i++;
      i++;

      const headerRe = /^\[(?<idx>\d+)\]\s+(?<percent>[0-9]+(?:\.[0-9]+)?)\s+(?<self>[0-9]+(?:\.[0-9]+)?)\s+(?<children>[0-9]+(?:\.[0-9]+)?)\s*(?:(?<calls>\d+)(?:\/\d+)?)?\s*(?<name>.+)$/;
      const childRe = /^\s+(?<self>[0-9]+(?:\.[0-9]+)?)\s+(?<children>[0-9]+(?:\.[0-9]+)?)\s*(?:(?<calls>\d+)(?:\/\d+)?)?\s+(?<name>.+)$/;
      const sepRe = /^-{5,}/;

      let currentIdx = null;
      while (i < lines.length){
        const ln = lines[i];
        if (!ln.trim()){ i++; continue; }
        if (sepRe.test(ln)){ currentIdx = null; i++; continue; }
        if (ln.startsWith('[')){
          const m = ln.match(headerRe);
          if (m && m.groups){
            const idx = parseInt(m.groups.idx, 10);
            const percent = parseFloat(m.groups.percent);
            const selfSec = parseFloat(m.groups.self);
            const childSec = parseFloat(m.groups.children);
            const calls = m.groups.calls ? parseInt(m.groups.calls, 10) : null;
            let rawName = (m.groups.name || '').trim();
            const t = stripTrailingIndex(rawName);
            const name = cleanLeadingArtifacts(t.name);
            nodes.set(idx, { idx, name, percent, self_seconds: selfSec, children_seconds: childSec, calls, children: [] });
            currentIdx = idx;
          }
          i++; continue;
        }
        if (currentIdx != null){
          const m = ln.match(childRe);
          if (m && m.groups){
            // Validate numbers exist; a few formats may omit
            try{ void parseFloat(m.groups.self); void parseFloat(m.groups.children); } catch{ i++; continue; }
            const calls = m.groups.calls ? parseInt(m.groups.calls, 10) : null;
            const t = stripTrailingIndex((m.groups.name||'').trim());
            const childName = cleanLeadingArtifacts(t.name);
            // Child reference must include trailing [idx]; otherwise we cannot link by idx.
            const idxMatch = (m.groups.name||'').match(/\[(\d+)\]\s*$/);
            if (idxMatch){
              const childIdx = parseInt(idxMatch[1], 10);
              const node = nodes.get(currentIdx);
              if (node) node.children.push([childIdx, calls]);
            }
          }
        }
        i++;
      }
      return nodes;
    }

    function buildTree(nodesMap, rootIdx, path){
      const pathSet = new Set(path || []);
      if (!nodesMap.has(rootIdx)){
        return { name: `[missing ${rootIdx}]`, children: [] };
      }
      const n = nodesMap.get(rootIdx);
      const total = (n.self_seconds||0) + (n.children_seconds||0);
      const out = {
        name: n.name,
        total_seconds: total,
        self_seconds: n.self_seconds||0,
        children_seconds: n.children_seconds||0,
        percent: n.percent||0,
        calls: n.calls ?? null,
        children: []
      };
      const newPath = [...pathSet, rootIdx];
      for (const [childIdx, _callcount] of (n.children||[])){
        if (pathSet.has(childIdx)){
          const childNode = nodesMap.get(childIdx);
          const childName = childNode ? childNode.name : `[missing ${childIdx}]`;
          out.children.push({ name: `${childName} (cycle)`, total_seconds: childNode ? (childNode.self_seconds||0) : 0, children: [] });
        } else {
          out.children.push(buildTree(nodesMap, childIdx, newPath));
        }
      }
      return out;
    }

    const totalSeconds = parseTotalSeconds();
    const nodes = parseCallGraph();
    let rootIdx = 1;
    if (!nodes.has(1)){
      // choose smallest index if 1 missing
      const ids = Array.from(nodes.keys());
      if (ids.length) rootIdx = Math.min(...ids);
    }
    const tree = nodes.size ? buildTree(nodes, rootIdx, []) : { name: 'program', total_seconds: totalSeconds, children: [] };
    const root = { name: 'program', total_seconds: totalSeconds, children: tree && tree.name !== 'program' ? [tree] : (tree.children || []) };
    return root;
  }

  function fmtSeconds(s){ return `${s.toFixed(3)}s`; }
  function fmtPercent(p){ return `${p.toFixed(2)}%`; }
  function cleanLabel(name){
    if(!name) return '[unnamed]';
    let full = String(name).trim();
    full = full.replace(/\s+\[self\]$/, ''); // drop synthetic suffix if present
    // Prefer a regex that finds the last scoped function-like token before its parameter list
    // Examples matched: pj_sweep(, _M_realloc_insert(, operator[] (, operator() (, ~CPG(
    const re = /(?:^|::)(operator\[\]|operator\(\)|operator[^\s(]*|~?[A-Za-z_]\w*)\s*\(/g;
    let m, lastToken = null;
    while ((m = re.exec(full)) !== null){ lastToken = m[1]; }
    if (lastToken){
      // Normalize some operator spellings
      if (/^operator/.test(lastToken)){
        if (lastToken.startsWith('operator[]')) return 'operator[]';
        if (lastToken.startsWith('operator()')) return 'operator()';
        if (lastToken.startsWith('operator=')) return 'operator=';
        return 'operator';
      }
      return lastToken;
    }
    // Fallback: take text before first '(' then last :: component
    const paren = full.indexOf('(');
    const head = paren >= 0 ? full.slice(0, paren) : full;
    const j = head.lastIndexOf('::');
    let seg = j >= 0 ? head.slice(j+2) : head;
    seg = seg.replace(/<[^<>]*>/g, '').replace(/\s+const\b/g, '').replace(/[&*]+/g, '').trim();
    if (!seg){
      const toks = head.split(/[^A-Za-z0-9_~]+/).filter(Boolean);
      if (toks.length) seg = toks[toks.length-1];
    }
    return seg || '[unnamed]';
  }

  function displayNameForNode(d){
    // If this is a synthetic [self] node, display parent's short name + tag
    if (d.data && d.data.name === '[self]'){
      const parentName = d.parent && d.parent.data ? d.parent.data.fullName : d.data.fullName;
      return `${cleanLabel(parentName)} [self]`;
    }
    const nm = (d.data && (d.data.fullName || d.data.name)) || '';
    return cleanLabel(nm);
  }

  function chooseInterpolator(name){
    const map = {
      interpolateTurbo: d3.interpolateTurbo,
      interpolateViridis: d3.interpolateViridis,
      interpolateMagma: d3.interpolateMagma,
      interpolatePlasma: d3.interpolatePlasma,
      interpolateSpectral: d3.interpolateSpectral,
    };
    return map[name] || d3.interpolateTurbo;
  }

  function buildAllocatedTree(rootTree){
    programTotal = Number(rawData?.total_seconds || 0);
    const rootTotal = Number(rootTree?.total_seconds || programTotal || 1);

    function alloc(node, allocated, path){
      const total = Number(node.total_seconds || 0);
      const selfSec = Number(node.self_seconds || 0);
      const children = Array.isArray(node.children) ? node.children : [];
      const scale = total > 0 ? (allocated / total) : 0;
      const selfValue = selfSec * scale;
      const childrenBudget = Math.max(allocated - selfValue, 0);
      const out = {
        uid: path,
        name: node.name || '[unnamed]',
        fullName: node.name || '[unnamed]',
        value: allocated,
        self: selfValue,
        percent: programTotal > 0 ? (allocated / programTotal * 100.0) : 0,
        calls: node.calls ?? null,
        children: []
      };
      if (selfValue > 0) {
        out.children.push({
          uid: `${path}/[self]`,
          name: '[self]', fullName: `${out.fullName} [self]`,
          value: selfValue, self: selfValue, percent: programTotal>0 ? (selfValue/programTotal*100):0,
          calls: node.calls ?? null, children: []
        });
      }
      if (children.length > 0) {
        const base = children.reduce((acc, ch)=>acc + Number(ch.total_seconds || 0), 0);
        for (let i=0; i<children.length; i++){
          const ch = children[i];
          const chTotal = Number(ch.total_seconds || 0);
          const chAlloc = base > 0 ? (childrenBudget * (chTotal / base)) : 0;
          out.children.push(alloc(ch, chAlloc, `${path}/${i}`));
        }
      }
      return out;
    }
    return alloc(rootTree, rootTotal, '0');
  }

  function pruneByDepthAndPercent(tree, maxDepth, minPercent){
    function rec(node, depth){
      // Drop whole node if it doesn't meet threshold
      if (node.percent < minPercent) return null;

      // Base leaf (no children), keep as-is
      if (!node.children || node.children.length === 0) return node;

      // If we've reached maxDepth, keep node as a leaf (collapse subtree)
      if (depth >= maxDepth){
        return { ...node, children: [] };
      }

      // Recurse into children and collect filtered vs kept
      let kept = [];
      let filteredValue = 0;
      for (const ch of node.children){
        const res = rec(ch, depth+1);
        if (res){
          kept.push(res);
        } else {
          // Accumulate the invisible children's area into an "[other]" bucket
          filteredValue += (ch.value || 0);
        }
      }

      // If some children were filtered due to minPercent, preserve their mass via an "[other]" leaf
      if (filteredValue > 0){
        kept.push({
          name: '[other]',
          fullName: `${node.fullName} [other]`,
          value: filteredValue,
          self: 0,
          percent: programTotal > 0 ? (filteredValue / programTotal * 100.0) : 0,
          calls: null,
          children: []
        });
      }

      return { ...node, children: kept };
    }
    return rec(tree, 0);
  }

  function layoutTreemap(tree){
    const w = svg.node().clientWidth || 1200;
    const h = svg.node().clientHeight || 700;
    svg.attr('viewBox', `0 0 ${w} ${h}`);

    // inner margins to avoid hugging edges and leave room under breadcrumb
    const margin = {top: 34, right: 12, bottom: 8, left: 12};
    const innerW = Math.max(10, w - margin.left - margin.right);
    const innerH = Math.max(10, h - margin.top - margin.bottom);

    // IMPORTANT: Only leaf nodes should contribute value to avoid double-counting.
    // Internal nodes carry allocated bookkeeping but must sum as 0 here.
    const root = d3.hierarchy(tree)
      .sum(d => (d.children && d.children.length ? 0 : (d.value || 0)))
      .sort((a,b)=> (b.value||0) - (a.value||0));
    const treemap = d3.treemap()
      .size([innerW, innerH])
      .paddingInner(1)
      .paddingOuter(2)
      .tile(d3.treemapSquarify.ratio(1.2)); // squarified like WinDirStat
    treemap(root);
    return { root, size: {w,h}, margin };
  }

  function colorScale(by, palette, root){
    const interp = chooseInterpolator(palette);
    if (by === 'depth'){
      return (d) => interp(Math.min(1, d.depth/8));
    } else if (by === 'hierarchy'){
      // Group by the first-level ancestor under the current root; related parents share base color.
      const hashToUnit = (s)=>{
        let h = 2166136261 >>> 0; // FNV-1a base
        for (let i=0;i<s.length;i++){ h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
        return (h >>> 0) / 0xffffffff;
      };
      return (d) => {
        const anc = d.ancestors();
        // anc[anc.length-1] is the leaf; anc[0] is the render root
        const groupNode = anc.length > 1 ? anc[anc.length-2] : anc[0];
        const key = (groupNode && groupNode.data && (groupNode.data.fullName || groupNode.data.name)) || '';
        const t = hashToUnit(key);
        const base = d3.hsl(interp(t));
        // Slightly darken deeper nodes within the same group for visual hierarchy
        const depthFromGroup = Math.max(0, anc.length - 2);
        const l = Math.max(0.15, Math.min(0.9, base.l - 0.05 * Math.min(depthFromGroup, 6)));
        base.l = l;
        return base.formatHex();
      };
    } else {
      return (d) => {
        const p = d.data.percent || 0;
        const t = Math.max(0, Math.min(1, p / 5.0));
        return interp(0.15 + 0.75*t);
      };
    }
  }

  function renderTreemap(tree){
    const maxDepth = Number(elMaxDepth.value || 6);
    const minPercent = Number(elMinPercent.value || 0);
    elMinPercentLabel.textContent = `${minPercent}%`;

    const pruned = pruneByDepthAndPercent(tree, maxDepth, minPercent);

    // Normalize leaf areas to fully fill the canvas (guard against any rounding/drift)
    (function normalizeLeaves(node){
      // collect leaves
      const leaves = [];
      (function collect(n){
        if (!n.children || n.children.length === 0) { leaves.push(n); return; }
        n.children.forEach(collect);
      })(node);
      const total = leaves.reduce((a, l)=>a + (l.value||0), 0);
      if (total > 0) {
        const scale = (node.value || total) / total;
        leaves.forEach(l => {
          l.value = (l.value||0) * scale;
          l.percent = programTotal>0 ? (l.value/programTotal*100.0) : 0;
        });
      }
    })(pruned);

  const {root, size, margin} = layoutTreemap(pruned);
  const fill = colorScale(elColorBy.value, elPalette.value, root);

    svg.selectAll('*').remove();

  const g = svg.append('g').attr('transform', `translate(${margin.left},${margin.top})`);
  // Hide empty hint when rendering
  const hint = document.getElementById('emptyHint');
  if (hint) hint.style.display = 'none';
    const leaves = root.leaves();
    const nodes = g.selectAll('g.node').data(leaves).enter().append('g').attr('class','node')
      .attr('transform', d=>`translate(${d.x0},${d.y0})`);

  // Overlay groups for ancestor shading and outlines, and a highlight layer to redraw hovered tile on top
  const overlayFill = svg.append('g').attr('class','overlay-fill').attr('transform', `translate(${margin.left},${margin.top})`).attr('pointer-events','none');
  const overlayStroke = svg.append('g').attr('class','overlay-stroke').attr('transform', `translate(${margin.left},${margin.top})`).attr('pointer-events','none');
  const overlayHighlight = svg.append('g').attr('class','overlay-highlight').attr('transform', `translate(${margin.left},${margin.top})`).attr('pointer-events','none');

    nodes.append('rect')
      .attr('width', d=>Math.max(0, d.x1-d.x0))
      .attr('height', d=>Math.max(0, d.y1-d.y0))
      .attr('rx', 3)
      .attr('ry', 3)
      .attr('fill', d=>fill(d))
      .on('mousemove', (event, d)=>{
        const data = d.data;
        // Build cleaned callgraph path from current view root to this leaf (skip [self])
        const chain = d.ancestors().slice().reverse()
          .filter(n => n.data && n.data.name !== '[self]')
          .map(n => cleanLabel(n.data.fullName || n.data.name || ''));
        const callsContext = (data.calls_context != null) ? String(data.calls_context) : null;
        const callsStr = callsContext ?? ((data.calls != null) ? String(data.calls) : '-'); 
        const html = [
          `<b>${cleanLabel(data.fullName || data.name || '')}</b>`,
          `Allocated: ${fmtSeconds(data.value)}`,
          `Self: ${fmtSeconds(data.self||0)}`,
          `Percent of program: ${fmtPercent(data.percent||0)}`,
          `${callsContext ? 'Calls (context)' : 'Calls (global)'}: ${callsStr}`,
          chain.length > 1 ? (`Path: ` + chain.join(' › ')) : ''
        ].filter(Boolean).join('<br>');
  // Include full name explicitly
  const fullLine = data.fullName && data.fullName !== cleanLabel(data.fullName) ? `<div class="tooltip-full">${data.fullName}</div>` : '';
  tooltip.html(fullLine + html);
        // Clamp tooltip to chart bounds
        const chart = document.getElementById('chart');
        const crect = chart.getBoundingClientRect();
        const tip = document.getElementById('tooltip');
        const pad = 8;
        const trect = tip.getBoundingClientRect(); // previous; width may be from last frame
        let x = event.clientX - crect.left + 12;
        let y = event.clientY - crect.top + 12;
        const tw = tip.offsetWidth || trect.width || 220;
        const th = tip.offsetHeight || trect.height || 80;
        if (x + tw + pad > crect.width) x = Math.max(pad, crect.width - tw - pad);
        if (y + th + pad > crect.height) y = Math.max(pad, crect.height - th - pad);
        tooltip.style('left', `${x}px`).style('top', `${y}px`).style('opacity', 1);

        // Draw ancestor shading and outlines (exclude leaf; include root), with outer ancestors darker
        const ancestors = d.ancestors().slice(1); // drop leaf only
        const n = ancestors.length;
        const fillData = ancestors.map((a, idx)=>{
          // idx 0 is parent (inner), idx n-1 is root (outer)
          const rel = n > 1 ? (idx/(n-1)) : 1; // outer has rel=1
          const alpha = 0.28 * rel + 0.06 * (1-rel); // range ~[0.06,0.28]
          return {x:a.x0,y:a.y0,w:a.x1-a.x0,h:a.y1-a.y0, alpha};
        });
        const fillSel = overlayFill.selectAll('rect.ancestor-fill').data(fillData, (r,i)=>i);
        fillSel.enter().append('rect').attr('class','ancestor-fill')
          .attr('x', r=>r.x).attr('y', r=>r.y)
          .attr('width', r=>Math.max(0,r.w)).attr('height', r=>Math.max(0,r.h))
          .attr('fill', '#000000').attr('fill-opacity', r=>r.alpha);
        fillSel
          .attr('x', r=>r.x).attr('y', r=>r.y)
          .attr('width', r=>Math.max(0,r.w)).attr('height', r=>Math.max(0,r.h))
          .attr('fill-opacity', r=>r.alpha);
        fillSel.exit().remove();

        const strokeData = ancestors.map((a, idx)=>{
          const rel = n > 1 ? (idx/(n-1)) : 1; // outer highest opacity
          const alpha = 0.35 * rel + 0.10 * (1-rel); // range ~[0.10,0.35]
          return {x:a.x0,y:a.y0,w:a.x1-a.x0,h:a.y1-a.y0, alpha};
        });
        const strokeSel = overlayStroke.selectAll('rect.ancestor-stroke').data(strokeData, (r,i)=>i);
        strokeSel.enter().append('rect').attr('class','ancestor-stroke')
          .attr('x', r=>r.x).attr('y', r=>r.y)
          .attr('width', r=>Math.max(0,r.w)).attr('height', r=>Math.max(0,r.h))
          .attr('fill', 'none').attr('stroke', '#ffffff').attr('stroke-width', 1.5).attr('stroke-opacity', r=>r.alpha);
        strokeSel
          .attr('x', r=>r.x).attr('y', r=>r.y)
          .attr('width', r=>Math.max(0,r.w)).attr('height', r=>Math.max(0,r.h))
          .attr('stroke-opacity', r=>r.alpha);
        strokeSel.exit().remove();

        // Redraw hovered tile and its texts above overlays so it stays bright
        overlayHighlight.selectAll('*').remove();
        // ClipPath to keep texts within tile
        // Redraw rect with solid fill (gradients removed)
        const base = fill(d);
        overlayHighlight.append('rect')
          .attr('x', d.x0).attr('y', d.y0)
          .attr('width', Math.max(0, d.x1-d.x0)).attr('height', Math.max(0, d.y1-d.y0))
          .attr('rx', 3).attr('ry', 3)
          .attr('fill', base);
        // Percent text centered but slightly lower than center
        const w = Math.max(0, d.x1-d.x0), h = Math.max(0, d.y1-d.y0);
        const p = d.data.percent || 0;
        const showPercent = (w >= 36 && h >= 18) && (p >= 0.05);
        if (showPercent){
          const size = `${Math.max(10, Math.min(28, Math.min(w,h)*0.20))}px`;
          const yoff = Math.min(22, h*0.12);
          overlayHighlight.append('text')
            .attr('class','node-percent')
            .attr('text-anchor','middle')
            .attr('dominant-baseline','central')
            .attr('x', d.x0 + w/2)
            .attr('y', d.y0 + h/2 + yoff)
            .style('font-size', size)
            .text(p >= 1.0 ? `${p.toFixed(0)}%` : `${p.toFixed(1)}%`);
        }
        // Label
        const name = (d.data.percent >= LABEL_MIN_PERCENT) ? displayNameForNode(d) : '';
        if (name){
          const size = `${Math.max(10, Math.min(18, Math.min(w,h)*0.12))}px`;
          overlayHighlight.append('text')
            .attr('class','node-label')
            .attr('x', d.x0 + 4)
            .attr('y', d.y0 + 16)
            .style('font-size', size)
            .text(name);
        }
      })
      .on('mouseleave', ()=>{ tooltip.style('opacity', 0); svg.selectAll('rect.ancestor-fill').remove(); svg.selectAll('rect.ancestor-stroke').remove(); overlayHighlight.selectAll('*').remove(); })
      .on('click', (event, d)=>{
        // Zoom to the clicked leaf's structural ancestor (skip [self])
        const path = d.ancestors().reverse();
        const anchor = [...path].reverse().find(n => n.data && n.data.name !== '[self]') || d;
        if (anchor.data && anchor.data.name === '[other]') return; // don't zoom into synthetic bucket
        const uid = anchor.data && anchor.data.uid;
        if (uid != null && uidIndex.has(uid)){
          currentRoot = uidIndex.get(uid);
        } else {
          currentRoot = anchor.data; // fallback
        }
        update();
      });

    const LABEL_MIN_PERCENT = 0.5;
    // Percent centered in each tile; show only if rect is large enough
    nodes.append('text')
      .attr('class','node-percent')
      .attr('text-anchor','middle')
      .attr('dominant-baseline','central')
      .attr('x', d=>Math.max(0, (d.x1-d.x0)/2))
      .attr('y', d=>{
        const h = Math.max(0, d.y1-d.y0);
        return Math.max(0, (h/2) + Math.min(22, h*0.12));
      })
      .style('font-size', d=>{
        const w = Math.max(0, d.x1-d.x0), h = Math.max(0, d.y1-d.y0);
        const base = Math.min(w, h) * 0.20; // scale with tile size
        const clamped = Math.max(10, Math.min(28, base));
        return `${clamped}px`;
      })
      .text(d=>{
        const w = Math.max(0, d.x1-d.x0), h = Math.max(0, d.y1-d.y0);
        if (w < 36 || h < 18) return '';
        const p = d.data.percent || 0;
        return p >= 1.0 ? `${p.toFixed(0)}%` : (p >= 0.05 ? `${p.toFixed(1)}%` : '');
      });

    // Label near top-left; hide if too small
    nodes.append('text')
      .attr('class','node-label')
      .attr('x', 4)
      .attr('y', 16)
      .style('font-size', d=>{
        const w = Math.max(0, d.x1-d.x0), h = Math.max(0, d.y1-d.y0);
        const base = Math.min(w, h) * 0.12;
        const clamped = Math.max(10, Math.min(18, base));
        return `${clamped}px`;
      })
      .text(d=> (d.data.percent >= LABEL_MIN_PERCENT ? displayNameForNode(d) : ''))
      .each(function(d){
        const rectW = Math.max(0, d.x1-d.x0)-8;
        if (rectW < 32) { d3.select(this).text(''); return; }
        let t = d3.select(this);
        let label = t.text();
        if (this.getComputedTextLength() > rectW){
          for (let i=label.length-1;i>3 && this.getComputedTextLength()>rectW;i--){
            label = label.slice(0, i);
            t.text(label + '…');
          }
        }
      });

    // Breadcrumb (clickable)
    const path = [];
    let p = currentRoot;
    while (p){ path.push(p); p = p.__parent; }
    path.reverse();
    const html = path.map((node, idx)=>{
      const name = cleanLabel(node.name);
      return `<span class="crumb" data-idx="${idx}">${name}</span>`;
    }).join(' / ');
    breadcrumb.html(html || 'root');
    breadcrumb.selectAll('span.crumb').on('click', function(){
      const idx = +this.getAttribute('data-idx');
      currentRoot = path[idx];
      update();
    });
  }

  function renderFlame(tree){
    // In flame view, respect UI for depth and min percent as well
    const maxDepth = Number(elMaxDepth.value || 6);
    const minPercent = Number(elMinPercent.value || 0);
    elMinPercentLabel.textContent = `${minPercent}%`;

  const pruned = pruneByDepthAndPercent(tree, maxDepth, minPercent);

    // Normalize leaves to fill available width proportionally
    (function normalizeLeaves(node){
      const leaves = [];
      (function collect(n){
        if (!n.children || n.children.length === 0) { leaves.push(n); return; }
        n.children.forEach(collect);
      })(node);
      const total = leaves.reduce((a, l)=>a + (l.value||0), 0);
      if (total > 0) {
        const scale = (node.value || total) / total;
        leaves.forEach(l => {
          l.value = (l.value||0) * scale;
          l.percent = programTotal>0 ? (l.value/programTotal*100.0) : 0;
        });
      }
    })(pruned);

    const w = svg.node().clientWidth || 1200;
    const h = svg.node().clientHeight || 700;
    svg.attr('viewBox', `0 0 ${w} ${h}`);
    const margin = {top: 34, right: 12, bottom: 8, left: 12};
    const innerW = Math.max(10, w - margin.left - margin.right);
    const innerH = Math.max(10, h - margin.top - margin.bottom);

    const root = d3.hierarchy(pruned)
      // Use leaf values including synthetic [self] so parent width stays inclusive
      .sum(d => (d.children && d.children.length ? 0 : (d.value || 0)))
      .sort((a,b)=> (b.value||0) - (a.value||0));
    const partition = d3.partition().size([innerW, innerH]);
    partition(root);

    svg.selectAll('*').remove();
    const g = svg.append('g').attr('transform', `translate(${margin.left},${margin.top})`);
    const fill = colorScale(elColorBy.value, elPalette.value, root);

    const nodesData = root.descendants().filter(d => !(d.data && d.data.name === '[self]'));
    const nodes = g.selectAll('g.node')
      .data(nodesData)
      .enter().append('g')
      .attr('class', 'node')
      .attr('transform', d=>`translate(${d.x0},${d.y0})`);

    nodes.append('rect')
      .attr('width', d=>Math.max(0, d.x1 - d.x0))
      .attr('height', d=>Math.max(0, d.y1 - d.y0))
      .attr('rx', 3).attr('ry', 3)
      .attr('fill', d=>fill(d))
      .on('mousemove', (event, d)=>{
        const data = d.data;
        const chain = d.ancestors().slice().reverse()
          .filter(n => n.data && n.data.name !== '[self]')
          .map(n => cleanLabel(n.data.fullName || n.data.name || ''));
        const callsContext = (data.calls_context != null) ? String(data.calls_context) : null;
        const callsStr = callsContext ?? ((data.calls != null) ? String(data.calls) : '-');
        const html = [
          `<b>${cleanLabel(data.fullName || data.name || '')}</b>`,
          `Allocated: ${fmtSeconds(data.value)}`,
          `Self: ${fmtSeconds(data.self||0)}`,
          `Percent of program: ${fmtPercent(data.percent||0)}`,
          `${callsContext ? 'Calls (context)' : 'Calls (global)'}: ${callsStr}`,
          chain.length > 1 ? (`Path: ` + chain.join(' › ')) : ''
        ].filter(Boolean).join('<br>');
        const fullLine = data.fullName && data.fullName !== cleanLabel(data.fullName) ? `<div class="tooltip-full">${data.fullName}</div>` : '';
        tooltip.html(fullLine + html);
        const chart = document.getElementById('chart');
        const crect = chart.getBoundingClientRect();
        const tip = document.getElementById('tooltip');
        const pad = 8;
        const trect = tip.getBoundingClientRect();
        let x = event.clientX - crect.left + 12;
        let y = event.clientY - crect.top + 12;
        const tw = tip.offsetWidth || trect.width || 220;
        const th = tip.offsetHeight || trect.height || 80;
        if (x + tw + pad > crect.width) x = Math.max(pad, crect.width - tw - pad);
        if (y + th + pad > crect.height) y = Math.max(pad, crect.height - th - pad);
        tooltip.style('left', `${x}px`).style('top', `${y}px`).style('opacity', 1);
      })
      .on('mouseleave', ()=>{ tooltip.style('opacity', 0); })
      .on('click', (event, d)=>{
        const path = d.ancestors().reverse();
        const anchor = [...path].reverse().find(n => n.data && n.data.name !== '[self]') || d;
        if (anchor.data && anchor.data.name === '[other]') return;
        const uid = anchor.data && anchor.data.uid;
        if (uid != null && uidIndex.has(uid)){
          currentRoot = uidIndex.get(uid);
        } else {
          currentRoot = anchor.data;
        }
        update();
      });

    // Text thresholds tuned for bar-like shapes
    const LABEL_MIN_PERCENT = 0.5;
    nodes.append('text')
      .attr('class','node-percent')
      .attr('text-anchor','middle')
      .attr('dominant-baseline','central')
      .attr('x', d=>Math.max(0, (d.x1-d.x0)/2))
      .attr('y', d=>{
        const h = Math.max(0, d.y1-d.y0);
        return Math.max(0, h/2);
      })
      .style('font-size', d=>{
        const h = Math.max(0, d.y1-d.y0);
        const base = h * 0.55;
        const clamped = Math.max(9, Math.min(18, base));
        return `${clamped}px`;
      })
      .text(d=>{
        const w = Math.max(0, d.x1-d.x0), h = Math.max(0, d.y1-d.y0);
        if (w < 48 || h < 14) return '';
        const p = d.data.percent || 0;
        return p >= 1.0 ? `${p.toFixed(0)}%` : (p >= 0.05 ? `${p.toFixed(1)}%` : '');
      });

    nodes.append('text')
      .attr('class','node-label')
      .attr('x', 4)
      .attr('y', d=> 14)
      .style('font-size', d=>{
        const h = Math.max(0, d.y1-d.y0);
        const base = h * 0.38;
        const clamped = Math.max(9, Math.min(16, base));
        return `${clamped}px`;
      })
      .text(d=>{
        const h = Math.max(0, d.y1-d.y0);
        if (h < 16) return '';
        return (d.data.percent >= LABEL_MIN_PERCENT ? displayNameForNode(d) : '');
      })
      .each(function(d){
        const rectW = Math.max(0, d.x1-d.x0) - 8;
        if (rectW < 44) { d3.select(this).text(''); return; }
        let t = d3.select(this);
        let label = t.text();
        if (this.getComputedTextLength() > rectW){
          for (let i=label.length-1;i>3 && this.getComputedTextLength()>rectW;i--){
            label = label.slice(0, i);
            t.text(label + '…');
          }
        }
      });

    // Breadcrumb
    const path = [];
    let p = currentRoot;
    while (p){ path.push(p); p = p.__parent; }
    path.reverse();
    const html = path.map((node, idx)=>{
      const name = cleanLabel(node.name);
      return `<span class="crumb" data-idx="${idx}">${name}</span>`;
    }).join(' / ');
    breadcrumb.html(html || 'root');
    breadcrumb.selectAll('span.crumb').on('click', function(){
      const idx = +this.getAttribute('data-idx');
      currentRoot = path[idx];
      update();
    });
  }

  function update(){
    // Filters remain enabled for both views
    if (!rawData){
      const hint = document.getElementById('emptyHint');
      if (hint) hint.style.display = 'grid';
      svg.selectAll('*').remove();
      return;
    }
    const tree0 = Array.isArray(rawData.children) && rawData.children.length ? rawData.children[0] : rawData;
  allocatedRoot = buildAllocatedTree(tree0);
    uidIndex = new Map();
    (function attachParents(node, parent){
      node.__parent = parent || null;
      if (node.uid != null) uidIndex.set(node.uid, node);
      (node.children||[]).forEach(ch=>attachParents(ch, node));
    })(allocatedRoot, null);
    if (!currentRoot) currentRoot = allocatedRoot;
    if ((elViewMode?.value || 'treemap') === 'flame') {
      renderFlame(currentRoot);
    } else {
      renderTreemap(currentRoot);
    }
  }

  async function loadDefault(){
    const params = new URLSearchParams(location.search);
    const src = params.get('src');
    try{
      if (src){
        status.text('Loading…');
        const txt = await (await fetch(src)).text();
        rawData = parseGprofText(txt);
        status.text(`Loaded ${src} (gprof)`);
        currentRoot = null;
        update();
      } else {
        status.text('Select a gprof profile.txt');
      }
    }catch(err){
      status.text('Select a gprof profile.txt');
    }
  }

  // Auto-load on file selection (no Load button needed)
  document.getElementById('jsonFile').addEventListener('change', async ()=>{
    const file = document.getElementById('jsonFile').files?.[0];
    if (!file){ status.text('No file selected'); return; }
    const text = await file.text();
    const data = parseGprofText(text);
    if (!data || !Array.isArray(data.children) || data.children.length === 0){
      showToast('Invalid gprof profile.txt');
      status.text('Select a gprof profile.txt');
      return;
    }
    rawData = data;
    status.text(`Loaded ${file.name} (gprof)`);
    currentRoot = null; update();
  });

  // Drag-and-drop support on the chart
  (function setupDragDrop(){
    const chart = document.getElementById('chart');
    const prevent = (e)=>{ e.preventDefault(); e.stopPropagation(); };
    ['dragenter','dragover','dragleave','drop'].forEach(evt=>{
      chart.addEventListener(evt, prevent, false);
    });
    chart.addEventListener('drop', async (e)=>{
      const dt = e.dataTransfer;
      const file = dt && dt.files && dt.files[0];
      if (!file) return;
      const text = await file.text();
      const data = parseGprofText(text);
      if (!data || !Array.isArray(data.children) || data.children.length === 0){
        showToast('Invalid gprof profile.txt');
        status.text('Select a gprof profile.txt');
        return;
      }
      rawData = data;
      status.text(`Loaded ${file.name} (gprof)`);
      currentRoot = null; update();
    });
  })();

  // Toast helper
  function showToast(message){
    const host = document.getElementById('toast');
    if (!host) return;
    const el = document.createElement('div');
    el.className = 'toast-msg';
    el.textContent = message;
    host.appendChild(el);
    setTimeout(()=>{ el.remove(); }, 3000);
  }
  // Removed Reset button
  document.getElementById('btnOverlayUp').addEventListener('click', ()=>{
    if (currentRoot && currentRoot.__parent){ currentRoot = currentRoot.__parent; update(); }
  });
  window.addEventListener('keydown', (e)=>{
    const tag = (e.target && e.target.tagName) ? e.target.tagName.toLowerCase() : '';
    if (e.key === 'Escape' && tag !== 'input' && tag !== 'select' && tag !== 'textarea'){
      if (currentRoot && currentRoot.__parent){ currentRoot = currentRoot.__parent; update(); }
    }
  });
  elMaxDepth.addEventListener('input', ()=>update());
  elMinPercent.addEventListener('input', ()=>update());
  elColorBy.addEventListener('change', ()=>update());
  elPalette.addEventListener('change', ()=>update());
  if (elViewMode) elViewMode.addEventListener('change', ()=>update());

  loadDefault();
  window.addEventListener('resize', ()=>update());

  // Make the first header card act as a file button
  const ctrlFile = document.getElementById('controlFile');
  if (ctrlFile){
    ctrlFile.addEventListener('click', ()=>{
      const el = document.getElementById('jsonFile');
      if (el) el.click();
    });
  }
})();
