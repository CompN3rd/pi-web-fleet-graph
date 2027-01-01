import type { ApplicationPanelContextV5, PiWebPluginV5, SvgTemplateTag } from "@jmfederico/pi-web/plugin-api";
import { labelId, loadFleet, mergeLabel, saveProviderLabel, type Fleet, type Stats } from "./fleet.js";

type Machine = Fleet["nodes"][number];
type Point = { x: number; y: number };
type Vertex = Point & { machine: Machine };
type Provider = Machine["providers"][number];
function labelKey(machine: Machine, provider: Provider) {
  if (machine.identity !== "confirmed" || !machine.origin || provider.account) return;
  const name = provider.name.trim();
  if (machine.providers.some(p => p !== provider && p.name.trim() === name)) return;
  // A detected workspace can be renamed once across machines. Never bind a
  // manual label to a reusable gateway slot or a machine's display name.
  if (name.length <= 128 && !/[\x00-\x1f\x7f]/.test(name)) return labelId(name, provider.ref ?? machine.origin);
}

type ProviderGroup = {
  name: string;
  account: string;
  members: Map<string, boolean>;
};
const halfWidth = 78;
const halfHeight = 25;

// Unlabelled cards represent provider availability, not a verified shared login.
// Keep activity on each machine's link, even when the card is shared.
function groupProviders(nodes: Machine[], labels: Map<string, string>) {
  const groups = new Map<string, ProviderGroup>();
  for (const machine of nodes) {
    for (const provider of machine.providers) {
      const name = provider.name.trim();
      const account = provider.account?.trim() || labels.get(labelKey(machine, provider) ?? "") ||
        (provider.ref ? "Acct " + provider.ref.slice(0, 10) : "");
      const key = JSON.stringify([name, provider.ref ?? null, provider.ref ? null : account]);
      let group = groups.get(key);
      if (!group) {
        group = { name, account, members: new Map() };
        groups.set(key, group);
      }
      group.members.set(machine.id, provider.active || !!group.members.get(machine.id));
    }
  }
  return [...groups.values()];
}

function layout(fleet: Fleet, wide: boolean, labels: Map<string, string>) {
  const { center, nodes, edges } = fleet;
  const neighbors = new Set<string>();
  for (const { from, to } of edges) {
    if (from === center) neighbors.add(to);
    if (to === center) neighbors.add(from);
  }
  const rings: Machine[][] = [[], [], []];
  for (const node of nodes) {
    rings[node.id === center ? 0 : neighbors.has(node.id) ? 1 : 2].push(node);
  }
  const vertices = new Map<string, Vertex>();
  const orbits: Point[] = [];
  let rx = 0;
  let ry = 0;
  let extentX = 0;
  let extentY = 0;
  let bottom = 0;
  for (const [level, ring] of rings.entries()) {
    if (!ring.length) continue;
    if (level) {
      const radius = ring.length > 2 ? Math.SQRT1_2 / Math.sin(Math.PI / ring.length) : 1;
      rx = Math.max(rx + 210, radius * 210);
      ry = Math.max(ry + 98, radius * 98);
      if (ring.length > 2) orbits.push({ x: rx, y: ry });
    }
    const start = wide && ring.length <= 2 && rings[1].length <= 2 ? 0 : -Math.PI / 2;
    ring.forEach((machine, i) => {
      const angle = start + i * 2 * Math.PI / ring.length;
      const x = Math.round(rx * Math.cos(angle));
      const y = Math.round(ry * Math.sin(angle));
      vertices.set(machine.id, { x, y, machine });
      extentX = Math.max(extentX, Math.abs(x) + halfWidth);
      extentY = Math.max(extentY, Math.abs(y) + halfHeight);
      bottom = Math.max(bottom, y + halfHeight);
    });
  }

  // Keep the machine topology independent of the number of provider accounts.
  // Sort by the average source position to reduce crossings without moving
  // accounts around whenever a request starts or finishes.
  const groups = groupProviders(nodes, labels).map(group => {
    const links = [...group.members].map(([id, active]) => ({ vertex: vertices.get(id)!, active }));
    links.sort((a, b) => a.vertex.x - b.vertex.x || a.vertex.y - b.vertex.y);
    const meanX = links.reduce((sum, link) => sum + link.vertex.x, 0) / links.length;
    return { name: group.name, account: group.account, links, meanX };
  }).sort((a, b) => a.meanX - b.meanX);
  const columns = Math.max(wide ? 3 : 2, Math.floor(2 * extentX / 184));
  const cards = groups.map((group, i) => {
    const row = Math.floor(i / columns);
    const count = Math.min(columns, groups.length - row * columns);
    return { ...group, row, x: (i % columns - (count - 1) / 2) * 184, y: bottom + 105 + row * 84 };
  });
  const radiusX = Math.max(extentX + 52, Math.min(columns, cards.length) * 92 + 12);
  const radiusY = extentY + 24;
  const height = cards.length ? radiusY + cards.at(-1)!.y + 45 : 2 * radiusY;
  return { vertices, orbits, cards, left: -radiusX, top: -radiusY, width: radiusX * 2, height, extentY, bottom };
}

function edgePath(a: Vertex, b: Vertex, mutual: boolean) {
  if (a === b) {
    const x = a.x + halfWidth;
    return `M${x} ${a.y - 12} c32 -22 32 46 2 24`;
  }
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const bend = mutual ? 28 / Math.hypot(dx, dy) : 0;
  const cx = (a.x + b.x) / 2 - dy * bend;
  const cy = (a.y + b.y) / 2 + dx * bend;
  function boundary(v: Vertex) {
    const x = cx - v.x;
    const y = cy - v.y;
    const scale = Math.min((halfWidth + 3) / Math.abs(x), (halfHeight + 3) / Math.abs(y));
    return `${v.x + x * scale} ${v.y + y * scale}`;
  }
  return `M${boundary(a)} Q${cx} ${cy} ${boundary(b)}`;
}

function shorten(value: string, limit: number) {
  let label = "";
  for (const char of value) {
    limit -= char.charCodeAt(0) >= 0x2e80 ? 2 : 1;
    if (limit < 0) return label + "…";
    label += char;
  }
  return label;
}

function drawMachine(svg: SvgTemplateTag, vertex: Vertex, current: boolean, selected: boolean, trace: string, select: () => void) {
  const { machine, x, y } = vertex;
  const { name, status, providers, identity } = machine;
  const warning = identity === "changed" || identity === "conflict";
  const caption = warning ? "ID " + identity : identity === "last-known" ? "Last known"
    : current ? `Current · ${status}` : status;
  return svg`
    <g class="machine" data-trace=${trace} transform=${`translate(${x} ${y})`} role="button" tabindex="0"
      aria-label=${`${name}, ${status}${identity ? ", " + identity : ""}${current ? ", current machine" : ""}, ${providers.length} providers`}
      aria-pressed=${selected} @click=${select} @keydown=${(event: KeyboardEvent) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          select();
        }
      }}>
      <title>${name} · ${machine.id} · ${status} · ${identity ?? "unverified"}</title>
      <foreignObject x="-78" y="-25" width="156" height="50">
        <div class=${current ? "node-surface current" : "node-surface"}></div>
      </foreignObject>
      <path class="screen" d="M-64 -9h18v13h-18z M-55 4v5m-6 0h12"/>
      <text class="name" x="-35" y="-3">${shorten(name, 12)}</text>
      <circle class=${status} cx="-31" cy="11" r="3.5"/>
      <text class=${warning ? "caption danger" : "caption"} x="-22" y="15">${caption}</text>
    </g>
  `;
}

type ProviderCard = ReturnType<typeof layout>["cards"][number];

function drawProviderLinks(svg: SvgTemplateTag, card: ProviderCard, map: ReturnType<typeof layout>, trace: string) {
  return card.links.map(({ vertex: v, active }, i) => {
    const targetX = card.x + 106 * ((i + 1) / (card.links.length + 1) - 0.5);
    const targetY = card.y - 23;
    const side = targetX < v.x ? -1 : 1;
    const blocked = [...map.vertices.values()].some(other =>
      other.y > v.y && Math.abs(other.x - v.x) < halfWidth);
    const lane = v.x + side * (halfWidth + 26 + 10 * v.y / map.extentY);
    // Exit sideways if another machine is directly below this one.
    const start = blocked
      ? `M${v.x + side * halfWidth} ${v.y} Q${lane} ${v.y} ${lane} ${v.y + 24} V${map.bottom}`
      : `M${v.x} ${v.y + halfHeight}`;
    const sourceX = blocked ? lane : v.x;
    const bendY = map.bottom + 36;
    // Reach later rows through the gap between adjacent provider cards.
    const centeredInGap = (card.x - map.cards[0].x) % 184 !== 0;
    const gutter = centeredInGap ? card.x : card.x + (sourceX < card.x ? -92 : 92);
    const route = card.row === 0
      ? `C${sourceX} ${bendY + 16} ${targetX} ${bendY} ${targetX} ${targetY}`
      : `C${sourceX} ${bendY + 8} ${gutter} ${bendY} ${gutter} ${bendY + 40} V${targetY - 38} C${gutter} ${targetY - 15} ${targetX} ${targetY - 33} ${targetX} ${targetY}`;
    return svg`<path class=${active ? "link flowing" : "link"} data-trace=${trace} d=${start + " " + route}
      marker-end=${active ? "url(#fleet-active-arrow)" : "url(#fleet-provider-arrow)"}>
      <title>${v.machine.name} → ${card.name} ${card.account} · ${active ? "active" : "no activity observed"}</title>
    </path>`;
  });
}

function drawProvider(svg: SvgTemplateTag, { x, y, links, name, account }: ProviderCard,
  trace: string, highlight: (source: "pointer" | "keyboard", on: boolean) => void) {
  const title = [name, account, ...links.map(({ vertex, active }) =>
    vertex.machine.name + (active ? " (active)" : ""))].filter(Boolean).join(" · ");
  return svg`
    <g class="provider-node" role="group" tabindex="0" data-trace=${trace}
      @pointerenter=${() => highlight("pointer", true)} @pointerleave=${() => highlight("pointer", false)}
      @focus=${() => highlight("keyboard", true)} @blur=${() => highlight("keyboard", false)} aria-label=${title} transform=${`translate(${x} ${y})`}>
      <title>${title}</title>
      <foreignObject x="-78" y="-21" width="156" height="42">
        <div class="node-surface"></div>
      </foreignObject>
      <circle class=${links.some(l => l.active) ? "online" : "unknown"} cx="-64" cy="0" r="4"/>
      <text class="provider" x="-53" y="-3">${shorten(name, 16)}</text>
      <text class="caption" x="-53" y="12">${account ? shorten(account, 17) : `${links.length} machine${links.length === 1 ? "" : "s"}`}</text>
    </g>
  `;
}

function overviewTitle(node: Machine, direct: Machine[]) {
  const displayName = (machine: Machine) => machine.name.trim().replace(/\s+/g, " ");
  const name = displayName(node);
  return direct.some(other => other !== node && displayName(other) === name)
    ? `${name} · ${node.slot ?? node.id}` : name;
}

function byteSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  return `${Number((bytes / 1024).toFixed(1))} KiB`;
}

function age(timestamp: number, now: number) {
  const seconds = Math.floor((now - timestamp) / 1000);
  if (seconds < 0) return "age unknown";
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}

function pullHealth({ sync, pull, knowledge, cached }: Machine, now: number) {
  const parts = [];
  if (sync && sync !== "synced") parts.push(sync);
  if (pull) parts.push(parts.length ? `last attempt: ${pull.kind}` : pull.kind);
  else if (!parts.length) parts.push(sync === "synced" ? "succeeded" : "unknown");
  const stale = pull?.successAt !== undefined && now - pull.successAt >= pull.staleAfterMs;
  if (pull?.successAt !== undefined) parts.push(`${stale ? "Stale · " : ""}last success ${age(pull.successAt, now)}`);
  else if (cached || pull || sync === "synced") parts.push("freshness unknown");
  const mismatch = knowledge && cached && knowledge.version !== cached.version;
  if (mismatch) parts.push(cached.version < knowledge.version ? "cache behind" : "versions differ");
  return { text: "Gateway pull · " + parts.join(" · "),
    warning: stale || mismatch || pull?.kind === "failed" || sync === "unavailable" };
}

function pressure(value?: number, limit?: number) {
  if (value === undefined || !limit) return;
  if (value >= limit) return "Full";
  if (value / limit >= .9) return "Near full";
}

function tighterLimit({ cards, cardLimit, bytes, byteLimit }: Stats) {
  const difference = cards / cardLimit - bytes / byteLimit;
  return difference === 0 ? "Equal utilization" : `Tighter limit: ${difference > 0 ? "cards" : "bytes"}`;
}

type Mount = (element: HTMLElement) => () => void;

// Lit owns the light DOM. Use the actual mount lifetime, independent of how
// often the host requests a new template for the same selected machine.
function registerPanel() {
  if (typeof HTMLElement === "undefined" || customElements.get("pi-fleet-graph")) return;
  customElements.define("pi-fleet-graph", class extends HTMLElement {
    private release?: () => void;
    private mount?: Mount;
    set connect(next: Mount) {
      if (next === this.mount) return;
      this.disconnectedCallback();
      this.mount = next;
      if (this.isConnected) this.connectedCallback();
    }
    connectedCallback() {
      this.release = this.mount?.(this);
    }
    disconnectedCallback() {
      this.release?.();
      this.release = undefined;
    }
    set frame(_value: string) {
      queueMicrotask(() => {
        const viewport = this.querySelector(".viewport");
        if (!viewport) return;
        viewport.scrollLeft = (viewport.scrollWidth - viewport.clientWidth) / 2;
        const box = viewport.querySelector("svg")?.viewBox.baseVal;
        if (box) viewport.scrollTop = -box.y / box.height * viewport.scrollHeight - viewport.clientHeight / 2;
      });
    }
  });
}

const plugin = {
  apiVersion: 5,
  name: "Fleet Graph",
  activate({ html, svg, lifetimeSignal }) {
    registerPanel();
    let context: ApplicationPanelContextV5;
    let fleet: Fleet | undefined;
    let selected: string | undefined;
    let detailsOpen = false;
    const openIndexes = new Set<string>();
    let copyLabel = "Copy UUID";
    let request: AbortController | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let unmount: (() => void) | undefined;
    let failed = false;
    let visible = false;
    let disposed = lifetimeSignal?.aborted ?? false;
    let wide = false;
    // Lit reuses SVG nodes by position when polling changes the inventory.
    const tracing = { pointer: -1, keyboard: -1 };
    let lastTrace: keyof typeof tracing = "pointer";
    const labels = new Map<string, string>();
    const legacyLabels = new Map<string, string>();
    let labelError = false;
    let savingLabel = false;

    function loadLabels(data: Fleet) {
      labels.clear();
      legacyLabels.clear();
      for (const machine of data.nodes) for (const provider of machine.providers) {
        const key = labelKey(machine, provider);
        if (!key) continue;
        const shared = data.providerLabels?.get(key);
        if (shared) {
          if (shared[2] !== null) labels.set(key, shared[2]);
          continue;
        }
        // Read old browser nicknames without uploading them automatically.
        try {
          const value = window.localStorage.getItem("fleet-graph:label:v1:" + key)?.trim();
          if (value && value.length <= 128) legacyLabels.set(key, value);
        } catch { /* Browser storage is optional. */ }
      }
    }

    async function saveLabel(node: Machine, provider: Provider, key: string, value: string, input?: HTMLInputElement) {
      if (!fleet || !node.origin || !node.labelRevision || failed || savingLabel || disposed) return;
      value = value.trim().slice(0, 128);
      const subject = provider.ref ?? node.origin;
      const seen = fleet.providerLabels?.get(key)?.[3] ?? 0;
      labelError = false;
      savingLabel = true;
      context.host.requestRender();
      try {
        const deadline = AbortSignal.timeout(12_000);
        const signal = lifetimeSignal ? AbortSignal.any([lifetimeSignal, deadline]) : deadline;
        const row = await saveProviderLabel(node, provider.name.trim(), subject, value, seen, signal);
        if (disposed || !fleet) return;
        mergeLabel(fleet.providerLabels ??= new Map(), row);
        loadLabels(fleet);
        stop();
        void refresh();
      } catch {
        labelError = true;
      } finally {
        savingLabel = false;
        if (!disposed) {
          if (input && selected === node.id) input.value = labels.get(key) ?? legacyLabels.get(key) ?? "";
          context.host.requestRender();
        }
      }
    }

    function stop() {
      clearTimeout(timer);
      request?.abort();
      request = undefined;
    }

    async function refresh() {
      if (!visible || disposed || request) return;
      clearTimeout(timer);
      const controller = request = new AbortController();
      context.host.requestRender();
      try {
        const result = await loadFleet(context, controller.signal);
        if (controller.signal.aborted) return;
        fleet = result;
        for (const id of openIndexes) {
          if (!result.nodes.some(node => node.id === id && node.connection !== "indirect")) openIndexes.delete(id);
        }
        loadLabels(result);
        if (!result.nodes.some(node => node.id === selected)) {
          selected = result.center;
          detailsOpen = false;
        }
        failed = false;
      } catch {
        if (controller.signal.aborted) return;
        failed = true;
      }
      request = undefined;
      timer = setTimeout(refresh, 15_000);
      context.host.requestRender();
    }

    function mount(element: HTMLElement) {
      if (disposed) return () => {};
      unmount?.();
      let intersecting = false;
      function updateVisibility() {
        if (unmount !== release) return;
        visible = intersecting && !document.hidden;
        if (visible) void refresh();
        else stop();
      }
      const visibility = new IntersectionObserver(([entry]) => {
        intersecting = entry.isIntersecting;
        updateVisibility();
      });
      const size = new ResizeObserver(([entry]) => {
        if (unmount !== release) return;
        const next = entry.contentRect.width >= 540;
        if (wide !== next) {
          wide = next;
          context.host.requestRender();
        }
      });
      unmount = release;
      visibility.observe(element);
      size.observe(element);
      document.addEventListener("visibilitychange", updateVisibility);
      function release() {
        if (unmount !== release) return;
        visibility.disconnect();
        size.disconnect();
        document.removeEventListener("visibilitychange", updateVisibility);
        visible = false;
        tracing.pointer = tracing.keyboard = -1;
        stop();
        unmount = undefined;
      }
      return release;
    }

    function dispose() {
      disposed = true;
      unmount?.();
      lifetimeSignal?.removeEventListener("abort", dispose);
    }
    lifetimeSignal?.addEventListener("abort", dispose, { once: true });

    function select(id: string) {
      selected = id;
      detailsOpen = true;
      copyLabel = "Copy UUID";
      labelError = false;
      context.host.requestRender();
    }

    function meter(label: string, value: number, limit: number, format: (n: number) => string = String) {
      const ratio = value / limit;
      const level = pressure(value, limit);
      const percent = ratio > 0 && ratio < .01 ? "<1%" : `${Math.floor(value * 100 / limit)}%`;
      return html`<span class="quota" data-level=${level ?? "normal"}>
        <span>${label} <b>${percent}</b>${level ? " · " + level : ""}</span>
        <span>${format(value)} / ${format(limit)}</span>
        <span class="track" aria-hidden="true"><span style=${`width:${Math.min(100, ratio * 100)}%`}></span></span>
      </span>`;
    }

    function breakdown(stats: Stats, source: string) {
      const { automatic, autoLimit, autoBytes, autoByteLimit, curated, evictions, failedWrites, rejections } = stats;
      const counters = [evictions !== undefined && `${evictions} evictions`,
        failedWrites !== undefined && `${failedWrites} failed writes`,
        rejections !== undefined && `${rejections} rejections`].filter(Boolean);
      return html`<div class="breakdown">
        <b>${source} · v${stats.version}</b>
        <div>${stats.cards} / ${stats.cardLimit} cards · ${stats.bytes} / ${stats.byteLimit} bytes</div>
        <div>${stats.projects} project${stats.projects === 1 ? "" : "s"}${stats.largest.length
          ? ` · Largest by card count: ${stats.largest.join(", ")}` : ""}</div>
        ${curated !== undefined ? html`<div>Curated: ${curated} cards</div>` : null}
        ${automatic === undefined ? null : autoLimit ? meter("Automatic cards", automatic, autoLimit)
          : html`<div>Automatic: ${automatic} cards</div>`}
        ${autoBytes === undefined ? null : autoByteLimit ? meter("Automatic bytes", autoBytes, autoByteLimit, byteSize)
          : html`<div>Automatic: ${autoBytes} bytes</div>`}
        ${counters.length ? html`<div class=${failedWrites || rejections ? "attention" : ""}>
          Since startup: ${counters.join(" · ")}</div>` : null}
      </div>`;
    }

    function knowledgeView(node: Machine, overviewName?: string) {
      const { knowledge, cached, pull, connection, status } = node;
      const stats = knowledge ?? cached;
      const now = Date.now();
      const health = pullHealth(node, now);
      const local = connection === "local";
      const role = overviewName === undefined ? "" : local ? "Local" : `Remote · ${status}`;
      const source = knowledge ? "Author index" : cached ? "Gateway cache only" : "Index unavailable";
      const autoCards = pressure(knowledge?.automatic, knowledge?.autoLimit);
      const autoBytes = pressure(knowledge?.autoBytes, knowledge?.autoByteLimit);
      const summary = html`
        <span class="index-title"><b>${overviewName ?? "Knowledge"}</b> ${role}${failed ? " · Stale view" : ""}</span>
        <span class="index-source">${source}${stats ? " · " + tighterLimit(stats) : ""}</span>
        ${stats ? meter("Cards", stats.cards, stats.cardLimit) : null}
        ${stats ? meter("Bytes", stats.bytes, stats.byteLimit, byteSize) : null}
        ${autoCards ? html`<span class="attention">Automatic cards · ${autoCards}</span>` : null}
        ${autoBytes ? html`<span class="attention">Automatic bytes · ${autoBytes}</span>` : null}
        ${node.capacityBlocked ? html`<span class="attention">Gateway cache full · pull skipped</span>` : null}
        ${local ? null : html`<span class=${health.warning ? "attention" : ""}>${health.text}</span>`}
      `;
      if (!stats && !pull) return html`<div class="index-item">${summary}</div>`;
      const more = html`
        ${knowledge ? breakdown(knowledge, "Author index") : null}
        ${cached ? breakdown(cached, "Gateway copy · cache limits") : null}
        ${stats ? html`<small>Stored JSON per origin, including local metadata where present.</small>` : null}
        ${pull ? html`<div class="breakdown">
          <b>Last gateway pull</b>
          <div>Attempt ${age(pull.attemptAt, now)} · ${pull.durationMs} ms</div>
          ${pull.bytes !== undefined ? html`<div>Response JSON: ${pull.bytes} bytes · not network traffic</div>` : null}
        </div>` : null}
      `;
      if (overviewName === undefined) return html`<div class="index-item">${summary}${more}</div>`;
      // Lit reuses list positions, so own the disclosure state by machine ID.
      function toggle(event: MouseEvent) {
        event.preventDefault();
        if (!openIndexes.delete(node.id)) openIndexes.add(node.id);
        context.host.requestRender();
      }
      return html`<details class="index-item" ?open=${openIndexes.has(node.id)}>
        <summary @click=${toggle}>${summary}</summary>${more}</details>`;
    }

    function details(node: Fleet["nodes"][number]) {
      const { connection, origin, identity } = node;
      const indirect = connection === "indirect";
      const route = indirect ? "Indirect · view only" : connection === "local" ? "Local"
        : node.status === "online" && !failed && node.writeRouteConfirmed
          ? "Direct · writes via PI WEB" : "Direct · writes unavailable";
      const active = node.providers.filter(p => p.active).map(p => p.name);
      const editable = node.providers.flatMap(provider => {
        const key = labelKey(node, provider);
        return key ? [{ key, provider }] : [];
      });
      async function copy(event: MouseEvent) {
        if (!origin) return;
        const input = (event.currentTarget as HTMLElement).parentElement?.querySelector("input");
        let label;
        try {
          await navigator.clipboard.writeText(origin);
          label = "Copied";
        } catch {
          if (input?.value !== origin) return;
          input.focus();
          input.select();
          label = "Selected · copy manually";
        }
        if (selected === node.id && !disposed) {
          copyLabel = label;
          context.host.requestRender();
        }
      }
      return html`
        <section class="details" aria-label="Machine details">
          <div class="summary">
            <strong>${node.name}</strong> · ${route}
            <small>${node.status} · ${indirect ? "reported " : ""}${identity ?? "unknown identity"}
              ${active.length ? " · Active " + active.join(", ") : ""}</small>
            ${origin ? html`<div class="origin">
              <input aria-label="Fleet origin" readonly .value=${origin}>
              <button type="button" @click=${copy}>${copyLabel}</button>
            </div>` : null}
            ${indirect ? null : knowledgeView(node)}
            ${editable.length ? html`<details class="labels">
              <summary>Provider labels</summary>
              <small>Shared with fleet peers. Use non-secret nicknames. Matching labels group unverified accounts;
                detected accounts keep their identity. Clear a label to reset.</small>
              ${!node.labelRevision || failed ? html`<small>Shared editing unavailable on this machine.</small>` : null}
              ${editable.map(({ key, provider }) => {
                const legacy = legacyLabels.get(key);
                const nickname = labels.get(key) ?? legacy ?? "";
                return html`<label>${provider.name}
                  <input maxlength="128" autocomplete="off" spellcheck="false"
                    ?disabled=${!node.labelRevision || failed || savingLabel}
                    placeholder=${provider.ref ? "Acct " + provider.ref.slice(0, 10) : "Account nickname"}
                    .value=${nickname}
                    @change=${(event: Event) => {
                      const input = event.currentTarget as HTMLInputElement;
                      return saveLabel(node, provider, key, input.value, input);
                    }}>
                </label>
                ${legacy ? html`<small>Nickname from this browser.</small>
                  <button type="button" ?disabled=${!node.labelRevision || failed || savingLabel}
                    @click=${() => saveLabel(node, provider, key, nickname)}>Share ${provider.name} nickname</button>` : null}`;
              })}
              ${savingLabel ? html`<small role="status">Saving shared nickname…</small>` : null}
              ${labelError ? html`<small role="alert">Couldn’t confirm the shared nickname. Refresh before retrying.</small>` : null}
            </details>` : null}
          </div>
          <button type="button" aria-label="Close details" @click=${() => {
            detailsOpen = false;
            context.host.requestRender();
          }}>×</button>
        </section>
      `;
    }

    function graph(data: Fleet, map: ReturnType<typeof layout>) {
      const { width, height, left, top, vertices, orbits, cards } = map;
      if (!cards[tracing.pointer]) tracing.pointer = -1;
      if (!cards[tracing.keyboard]) tracing.keyboard = -1;
      const traced = cards[tracing[lastTrace]] ?? cards[tracing.pointer] ?? cards[tracing.keyboard];
      const connected = new Set(traced?.links.map(link => link.vertex.machine.id));
      const trace = (match: boolean) => !traced ? "" : match ? "on" : "dim";
      const outgoing = new Map<string, Set<string>>();
      for (const { from, to } of data.edges) {
        if (!outgoing.has(from)) outgoing.set(from, new Set());
        outgoing.get(from)!.add(to);
      }
      return html`
        <div class="viewport" tabindex="0" role="region" aria-label="Fleet connections">
          <svg viewBox=${`${left} ${top} ${width} ${height}`} role="group"
            aria-label="Select a machine for details and provider labels. Hover or focus a provider to trace its connections."
            style=${`min-width:${width * 0.8}px;max-width:min(${width * 1.18}px,${58 * width / height}vh)`}>
            <defs>
              <marker id="fleet-graph-arrow" viewBox="0 0 10 10" refX="10" refY="5"
                markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                <path d="M0 0 10 5 0 10 2 5Z" class="arrow"/>
              </marker>
              <marker id="fleet-provider-arrow" viewBox="0 0 10 10" refX="10" refY="5" markerWidth="7" markerHeight="7" orient="auto" markerUnits="userSpaceOnUse">
                <path d="M0 0 10 5 0 10Z" fill="var(--muted)"/>
              </marker>
              <marker id="fleet-active-arrow" viewBox="0 0 10 10" refX="10" refY="5" markerWidth="8" markerHeight="8" orient="auto" markerUnits="userSpaceOnUse">
                <path d="M0 0 10 5 0 10Z" fill="var(--live)"/>
              </marker>
            </defs>
            ${orbits.map(({ x, y }) => svg`<ellipse rx=${x} ry=${y} class="orbit"/>`)}
            ${data.edges.map(({ from, to }) => {
              const a = vertices.get(from);
              const b = vertices.get(to);
              if (!a || !b) return null;
              const active = from === selected || to === selected;
              return svg`
                <path class=${active ? "edge" : "edge muted"} data-trace=${trace(false)} marker-end="url(#fleet-graph-arrow)"
                  d=${edgePath(a, b, !!outgoing.get(to)?.has(from))}>
                  <title>${a.machine.name} → ${b.machine.name}</title>
                </path>
              `;
            })}
            ${cards.map(card => drawProviderLinks(svg, card, map, trace(card === traced)))}
            ${cards.map((card, index) => drawProvider(svg, card, trace(card === traced), (source, on) => {
              if (on) lastTrace = source;
              tracing[source] = on ? index : -1;
              context.host.requestRender();
            }))}
            ${Array.from(vertices.values(), vertex => drawMachine(svg, vertex,
              vertex.machine.id === data.center, vertex.machine.id === selected, trace(connected.has(vertex.machine.id)), () => select(vertex.machine.id)))}
          </svg>
        </div>
      `;
    }

    function render(next: ApplicationPanelContextV5) {
      if (context?.machine.id !== next.machine.id) {
        stop();
        fleet = undefined;
        tracing.pointer = tracing.keyboard = -1;
        selected = undefined;
        detailsOpen = false;
        openIndexes.clear();
        failed = false;
        if (visible) queueMicrotask(refresh);
      }
      context = next;
      const selection = detailsOpen && fleet?.nodes.find(n => n.id === selected);
      const map = fleet?.nodes.length ? layout(fleet, wide, labels) : undefined;
      const direct = fleet?.nodes.filter(node => node.connection !== "indirect");
      return html`
        <pi-fleet-graph .connect=${mount} .frame=${`${context.machine.id}:${map?.width}:${map?.height}`}>
          <style>
            pi-fleet-graph {
              --ink: var(--pi-text, CanvasText);
              --muted: var(--pi-muted, GrayText);
              --line: var(--pi-border, #8892a755);
              --base: var(--pi-bg, Canvas);
              --card: var(--pi-surface, Canvas);
              --accent: color-mix(in srgb, var(--pi-accent, Highlight) 72%, var(--ink));
              --live: var(--pi-success, #168960);
              display: block; min-width: 0; overflow-wrap: anywhere;
              color: var(--ink); font: 13px/1.45 var(--pi-font, system-ui);
              & .row, & button {
                display: flex; gap: 7px; align-items: center; flex-wrap: wrap;
              }
              & .row { justify-content: space-between; padding: 10px 12px; }
              & .summary { flex: 1; min-width: 100px; }
              & strong { font-size: 14px; }
              & small { display: block; color: var(--muted); font-size: 12px; }
              & button {
                background: var(--card); color: var(--ink); border: 1px solid var(--line);
                font: inherit; padding: 4px 10px; min-height: 32px;
                cursor: pointer; max-width: 100%; white-space: normal;
              }
              & button:hover, & button:focus-visible { border-color: var(--accent); }
              & button:disabled { opacity: .65; cursor: progress; }
              & :focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
              & .details, & .origin { display: flex; flex-wrap: wrap; align-items: start; gap: 6px; }
              & .details { border-inline-start: 2px solid var(--accent); padding-inline: 10px 0; margin: 0 12px 10px; }
              & .labels { margin-top: 6px; }
              & .labels summary { cursor: pointer; }
              & .labels label { display: flex; flex-wrap: wrap; gap: 6px; justify-content: space-between; margin-top: 5px; }
              & .labels input { max-width: 100%; background: var(--card); color: var(--ink); border: 1px solid var(--line); padding: 4px; }
              & .origin { align-items: center; margin-top: 4px; }
              & .origin input {
                width: 37ch; max-width: 100%; font: 12px var(--pi-mono, monospace);
                border: 0; padding: 0; background: transparent; color: var(--ink);
              }
              & .knowledge { padding: 10px 12px; }
              & .index-grid {
                display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 290px), 1fr));
                align-items: start; gap: 8px; overflow: auto; max-height: 48vh; margin-top: 8px;
              }
              & .index-item {
                min-width: 0; background: var(--card); border: 1px solid var(--line);
                font-size: 12px; font-variant-numeric: tabular-nums;
              }
              & .details .index-item { margin-top: 8px; }
              & div.index-item, & .index-item summary { display: grid; gap: 3px; padding: 8px 10px; }
              & .index-item summary { cursor: pointer; list-style: none; }
              & .index-item summary::-webkit-details-marker { display: none; }
              & details.index-item:is(:hover, [open]) { border-color: var(--accent); }
              & details.index-item[open] { padding-bottom: 8px; }
              & details.index-item > :not(summary) { margin-inline: 10px; }
              & .index-title { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
              & .index-title b { margin-inline-end: auto; font-size: 13px; }
              & summary .index-title::before {
                content: ''; width: 6px; height: 6px; border: solid var(--accent); border-width: 0 2px 2px 0;
                transform: rotate(-45deg); margin-inline-end: 2px;
              }
              & [open] > summary .index-title::before { transform: rotate(45deg); }
              & .index-source { color: var(--muted); }
              & .quota {
                display: grid; grid-template-columns: auto auto; justify-content: space-between; gap: 2px 6px;
                padding-block: 1px 3px; --level: var(--accent);
              }
              & .track { grid-column: 1 / -1; height: 5px; background: color-mix(in srgb, var(--ink) 12%, var(--base)); }
              & .track span { display: block; height: 100%; background: var(--level); }
              & .quota[data-level="Near full"] { --level: var(--pi-warning, #bd7900); }
              & .quota[data-level="Full"] { --level: var(--pi-danger, #c44); }
              & .quota:not([data-level=normal]) > :first-child, & .attention {
                font-weight: 650; color: color-mix(in srgb, var(--level, var(--pi-warning, #bd7900)) 36%, var(--ink));
              }
              & .breakdown { border-top: 1px solid var(--line); padding-block: 6px 3px; }
              & .notice { margin: 0 12px 10px; color: var(--pi-warning, var(--ink)); }
              & .empty { color: var(--muted); padding: 36px 12px; text-align: center; }
              & .viewport {
                overflow: auto; max-height: 58vh; border-block: 1px solid var(--line);
                background: radial-gradient(var(--line) .8px, transparent .9px) center / 18px 18px var(--base);
              }
              & .viewport > svg { display: block; margin: auto; width: 100%; height: auto; }
              & .orbit, & .edge, & .screen, & .link { fill: none; stroke: var(--accent); stroke-width: 1.8; }
              & .orbit { stroke: var(--line); stroke-width: 1; stroke-dasharray: 4 5; }
              & .arrow { fill: var(--accent); }
              & .muted { opacity: .6; }
              & .machine { cursor: pointer; }
              & [data-trace="dim"] { opacity: .22; }
              & .link[data-trace="on"]:not(.flowing) { stroke: var(--accent); stroke-width: 2.4; }
              & [data-trace="on"] .node-surface { border: 2px solid var(--accent); }
              /* HTML surfaces follow the same CSS corner and shadow rules as
                 the host UI, including zero-radius themes. */
              & .node-surface {
                box-sizing: border-box; width: 100%; height: 100%;
                background: var(--card); border: 1px solid var(--line);
              }
              & .machine:is(:hover, [aria-pressed=true], :focus-visible) .node-surface {
                border: 2px solid var(--accent);
              }
              & .current {
                background: color-mix(in srgb, var(--accent) 15%, var(--card));
                border-color: var(--accent);
              }
              & text { fill: var(--ink); font-size: 12px; }
              & .provider, & .provider-node .caption { font-family: var(--pi-mono, monospace); }
              & .name { font-size: 13px; font-weight: 650; }
              & .caption { fill: var(--muted); font-size: 11px; }
              & .online { fill: var(--live); background: var(--live); }
              & .offline, & .caption.danger { fill: var(--pi-danger, #c44); background: var(--pi-danger, #c44); }
              & .unknown { fill: var(--muted); background: var(--muted); }
              & .link { stroke: var(--muted); stroke-width: 1.4; }
              & .flowing { stroke: var(--live); stroke-width: 2.4; stroke-dasharray: 5 4; }
            }
            @media (prefers-reduced-motion: no-preference) {
              pi-fleet-graph .flowing { animation: fleet-graph-flow .85s linear infinite; }
            }
            @keyframes fleet-graph-flow { to { stroke-dashoffset: -18; } }
          </style>
          <div class="row">
            <div class="summary">
              <strong>${context.machine.name}</strong>
              <small role="status">${!fleet ? failed ? "Fleet unavailable" : "Loading fleet…"
                : `${fleet.nodes.length} machine${fleet.nodes.length === 1 ? "" : "s"} · ${map?.cards.length ?? 0} provider${map?.cards.length === 1 ? "" : "s"}`}</small>
            </div>
            <button type="button" ?disabled=${!!request} @click=${refresh}>
              <svg width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
                <path d="M17 9a7 7 0 1 0-1 5 M17 3v6h-6"/>
              </svg>
              ${request ? "Refreshing…" : "Refresh"}
            </button>
          </div>
          ${selection ? details(selection) : null}
          ${failed ? html`<p class="notice" role="alert">Couldn’t refresh the fleet.
            ${fleet ? "Showing the last successful update." : "Try refreshing again."}</p>` : null}
          ${fleet?.warnings.map(warning => html`<p class="notice">${warning}</p>`)}
          ${map && fleet ? graph(fleet, map) : fleet ? html`<p class="empty">No machines reported.</p>` : null}
          ${direct?.length ? html`<section class="knowledge" aria-label="Knowledge capacity">
            <strong>Knowledge</strong>
            <small>Per-origin storage · Near full at 90% · Pulls into the local gateway</small>
            <div class="index-grid" role="region" tabindex="0" aria-label="Knowledge by machine">
              ${direct.map(node => knowledgeView(node, overviewTitle(node, direct)))}
            </div>
          </section>` : null}
        </pi-fleet-graph>
      `;
    }

    return {
      dispose,
      contributions: {
        applicationPanels: [{
          id: "overview",
          title: "Fleet Graph",
          icon: svg`
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <path d="M10.5 7.6 6.5 15.4M13.5 7.6 17.5 15.4M8 18h8"/>
              <circle cx="12" cy="5" r="3"/>
              <circle cx="5" cy="18" r="3"/>
              <circle cx="19" cy="18" r="3"/>
            </svg>
          `,
          render,
        }],
      },
    };
  },
} satisfies PiWebPluginV5;

export default plugin;
