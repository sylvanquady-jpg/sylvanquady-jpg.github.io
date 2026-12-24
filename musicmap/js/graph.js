// The record crate: a D3 force layout dressed as vinyl. The center artist
// spins on the turntable; peers wear a red label ring; every other record
// floats nearer the more connections it has.

/* global d3 */

const PEER_COLOR = '#C4472A';

export function createCrate(svgEl, { onHover, onLeave, onSelect, onDig }) {
  const svg = d3.select(svgEl);
  const defs = svg.append('defs');
  const root = svg.append('g').attr('class', 'crate-root');
  const linkLayer = root.append('g').attr('class', 'links');
  const nodeLayer = root.append('g').attr('class', 'nodes');

  // Shared vinyl gradient.
  const grad = defs.append('radialGradient').attr('id', 'vinyl');
  grad.append('stop').attr('offset', '0%').attr('stop-color', '#2b2724');
  grad.append('stop').attr('offset', '62%').attr('stop-color', '#141210');
  grad.append('stop').attr('offset', '100%').attr('stop-color', '#050404');
  const sheen = defs.append('linearGradient').attr('id', 'sheen').attr('x1', 0).attr('y1', 0).attr('x2', 1).attr('y2', 1);
  sheen.append('stop').attr('offset', '0%').attr('stop-color', '#fff').attr('stop-opacity', 0.14);
  sheen.append('stop').attr('offset', '45%').attr('stop-color', '#fff').attr('stop-opacity', 0);
  sheen.append('stop').attr('offset', '100%').attr('stop-color', '#fff').attr('stop-opacity', 0.07);

  const zoom = d3.zoom().scaleExtent([0.4, 2.5]).on('zoom', (e) => root.attr('transform', e.transform));
  svg.call(zoom).on('dblclick.zoom', null);

  let sim = null;
  let width = 0;
  let height = 0;
  let selectedKey = null;
  let playingKey = null;

  function size() {
    const r = svgEl.getBoundingClientRect();
    width = r.width;
    height = r.height;
  }

  function radius(d) {
    if (d.role === 'center') return Math.min(78, Math.max(56, width * 0.07));
    const base = d.role === 'peer' ? 34 : 20;
    const fans = d.fans || 0;
    return base + Math.min(14, Math.log10(1 + fans) * 2.2) + (d.shared > 1 ? 4 : 0);
  }

  function render(model) {
    size();
    if (sim) sim.stop();
    defs.selectAll('clipPath').remove();

    const nodes = model.nodes.map((n) => ({ ...n }));
    const byKey = new Map(nodes.map((n) => [n.key, n]));
    const links = model.links
      .map((l) => ({ ...l, source: byKey.get(l.source), target: byKey.get(l.target) }))
      .filter((l) => l.source && l.target);

    const center = nodes.find((n) => n.role === 'center');
    if (center) { center.fx = width / 2; center.fy = height / 2; }

    // Links.
    const link = linkLayer.selectAll('line').data(links, (l) => `${l.source.key}|${l.target.key}`);
    link.exit().remove();
    const linkEnter = link.enter().append('line').attr('class', 'link');
    const linkAll = linkEnter.merge(link)
      .attr('stroke-width', (l) => Math.min(5, 0.8 + l.weight * 0.9))
      .classed('link-lb', (l) => l.sources.has('listenbrainz') && !l.sources.has('deezer'))
      .classed('link-peer', (l) => l.sources.has('peer'));

    // Nodes.
    nodeLayer.selectAll('g.record').remove();
    const g = nodeLayer.selectAll('g.record').data(nodes, (d) => d.key).enter()
      .append('g')
      .attr('class', (d) => `record role-${d.role}`)
      .attr('tabindex', 0)
      .attr('role', 'button')
      .attr('aria-label', (d) => (d.role === 'center' ? `${d.name}, on the turntable. Activate to see the tracklist.` : `${d.name}. Activate to pull this record.`));

    const spin = g.append('g').attr('class', 'spin');

    spin.append('circle').attr('class', 'disc').attr('r', radius).attr('fill', 'url(#vinyl)');
    // Grooves.
    [0.86, 0.74, 0.62].forEach((k) => {
      spin.append('circle').attr('class', 'groove').attr('r', (d) => radius(d) * k);
    });
    // Center label: artist photo, or a colored paper label.
    g.each(function (d, i) {
      const r = radius(d);
      const lr = r * (d.role === 'center' ? 0.46 : 0.5);
      const id = `clip-${i}-${Math.random().toString(36).slice(2, 7)}`;
      defs.append('clipPath').attr('id', id).append('circle').attr('r', lr);
      const s = d3.select(this).select('.spin');
      if (d.picture) {
        s.append('image')
          .attr('href', d.role === 'center' ? d.pictureBig || d.picture : d.picture)
          .attr('x', -lr).attr('y', -lr).attr('width', lr * 2).attr('height', lr * 2)
          .attr('preserveAspectRatio', 'xMidYMid slice')
          .attr('clip-path', `url(#${id})`);
      } else {
        s.append('circle').attr('r', lr).attr('class', 'paper-label');
        s.append('text').attr('class', 'label-initial').attr('dy', '0.35em').text((d.name || '?').slice(0, 1).toUpperCase());
      }
      s.append('circle').attr('class', 'label-ring').attr('r', lr)
        .attr('stroke', d.role === 'peer' ? PEER_COLOR : 'rgba(245,240,232,0.5)')
        .attr('stroke-width', d.role === 'peer' ? 3 : 1);
      s.append('circle').attr('class', 'spindle').attr('r', Math.max(1.5, r * 0.04));
    });
    spin.append('circle').attr('class', 'sheen').attr('r', radius).attr('fill', 'url(#sheen)');

    // Name tags.
    g.append('text')
      .attr('class', 'tag')
      .attr('y', (d) => radius(d) + 14)
      .text((d) => d.name);
    g.filter((d) => d.shared > 1).append('text')
      .attr('class', 'shared-badge')
      .attr('y', (d) => radius(d) + 27)
      .text((d) => `shared by ${d.shared}`);

    // Tonearm on the turntable.
    g.filter((d) => d.role === 'center').each(function (d) {
      const r = radius(d);
      const arm = d3.select(this).append('g').attr('class', 'tonearm');
      arm.append('circle').attr('cx', r * 0.95).attr('cy', -r * 0.95).attr('r', r * 0.12);
      arm.append('path').attr('d', `M${r * 0.95},${-r * 0.95} L${r * 0.55},${-r * 0.1} L${r * 0.38},${r * 0.12}`);
      arm.append('rect').attr('x', r * 0.3).attr('y', r * 0.08).attr('width', r * 0.16).attr('height', r * 0.09).attr('rx', 2);
    });

    // Interaction.
    g.on('mouseenter', (e, d) => onHover(d))
      .on('mouseleave', (e, d) => onLeave(d))
      .on('click', (e, d) => { e.stopPropagation(); onSelect(d); })
      .on('dblclick', (e, d) => { e.stopPropagation(); if (d.role !== 'center') onDig(d); })
      .on('keydown', (e, d) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect(d); }
      });

    g.call(d3.drag()
      .on('start', (e, d) => { if (!e.active) sim.alphaTarget(0.2).restart(); if (d.role !== 'center') { d.fx = d.x; d.fy = d.y; } })
      .on('drag', (e, d) => { if (d.role !== 'center') { d.fx = e.x; d.fy = e.y; } })
      .on('end', (e, d) => { if (!e.active) sim.alphaTarget(0); if (d.role !== 'center') { d.fx = null; d.fy = null; } }));

    // Physics: stronger links pull records closer to the turntable.
    sim = d3.forceSimulation(nodes)
      .force('link', d3.forceLink(links).id((d) => d.key)
        .distance((l) => {
          const base = l.sources.has('peer') ? 210 : 150;
          return Math.max(90, base - l.weight * 18) + radius(l.target) * 0.6;
        })
        .strength((l) => Math.min(1, 0.25 + l.weight * 0.15)))
      .force('charge', d3.forceManyBody().strength((d) => (d.role === 'center' ? -900 : -260)))
      .force('collide', d3.forceCollide().radius((d) => radius(d) + 16).iterations(2))
      .force('x', d3.forceX(width / 2).strength(0.03))
      .force('y', d3.forceY(height / 2).strength(0.04))
      .on('tick', () => {
        linkAll
          .attr('x1', (l) => l.source.x).attr('y1', (l) => l.source.y)
          .attr('x2', (l) => l.target.x).attr('y2', (l) => l.target.y);
        g.attr('transform', (d) => `translate(${d.x},${d.y})`);
      });

    // Entrance: records slide out of the crate.
    g.style('opacity', 0).transition().delay((d, i) => (d.role === 'center' ? 0 : 120 + i * 25)).duration(400).style('opacity', 1);

    svg.call(zoom.transform, d3.zoomIdentity);
    // Once the records settle, zoom so the whole crate fits on screen.
    let fitted = false;
    const fit = () => {
      if (fitted) return;
      fitted = true;
      let x0 = Infinity; let y0 = Infinity; let x1 = -Infinity; let y1 = -Infinity;
      nodes.forEach((d) => {
        const r = radius(d) + 30;
        x0 = Math.min(x0, d.x - r); y0 = Math.min(y0, d.y - r);
        x1 = Math.max(x1, d.x + r); y1 = Math.max(y1, d.y + r + 14);
      });
      const pad = 24;
      const k = Math.min(1, (width - pad * 2) / (x1 - x0), (height - pad * 2) / (y1 - y0));
      const tx = width / 2 - k * (x0 + x1) / 2;
      const ty = height / 2 - k * (y0 + y1) / 2;
      svg.transition().duration(700).call(zoom.transform, d3.zoomIdentity.translate(tx, ty).scale(Math.max(0.4, k)));
    };
    sim.on('end.fit', fit);
    setTimeout(fit, 1800);
    applyAnnotations();
    highlight();
  }

  // Mode overlays. Analyze: overlap score under each record. Explore: a
  // colored ring per theme (scene / mood / rising / wildcard).
  let annot = null;
  function applyAnnotations() {
    if (!annot) return;
    const sel = nodeLayer.selectAll('g.record').filter((d) => d.role === 'record');
    sel.attr('class', (d) => {
      const base = `record role-${d.role}`;
      const theme = annot.mode === 'explore' ? ` theme-${annot.themeOf.get(d.key) || 'wild'}` : '';
      return base + theme;
    });
    sel.each(function (d) {
      const g = d3.select(this);
      const r = radius(d);
      let label = g.select('text.score-badge');
      if (label.empty()) label = g.append('text').attr('class', 'score-badge');
      const score = annot.scores.get(d.key);
      label.attr('y', r + (d.shared > 1 ? 40 : 27))
        .text(annot.mode === 'analyze' && score != null ? `overlap ${score}` : '');
      let ring = g.select('circle.theme-ring');
      if (ring.empty()) ring = g.insert('circle', ':first-child').attr('class', 'theme-ring');
      ring.attr('r', r + 6);
    });
    highlight();
  }

  function highlight() {
    nodeLayer.selectAll('g.record')
      .classed('selected', (d) => d.key === selectedKey)
      .classed('playing', (d) => d.key === playingKey);
  }

  return {
    render,
    annotate(a) { annot = a; applyAnnotations(); },
    setSelected(key) { selectedKey = key; highlight(); },
    setPlaying(key) { playingKey = key; highlight(); },
    resize() {
      if (!sim) return;
      size();
      const c = sim.nodes().find((n) => n.role === 'center');
      if (c) { c.fx = width / 2; c.fy = height / 2; }
      sim.force('x', d3.forceX(width / 2).strength(0.03)).force('y', d3.forceY(height / 2).strength(0.04));
      sim.alpha(0.3).restart();
    },
  };
}
