import { View, div, image, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import {
  agents,
  appHome,
  checking,
  closeOverlay,
  exec,
  openOverlay,
  props,
  setShared,
  shared,
  theme,
  window,
} from "herdr";

// Smart, low-noise refresh cadence so we never spam provider APIs:
// - Background fallback poll: 10 minutes (only while window is visible)
// - Agent turn-end refresh: debounced with a 90s minimum cooldown
// - Popover open: only auto-refreshes if snapshot is older than 3 minutes
// - Manual refresh (button / 'r'): 15s cooldown
// - Per-provider error/429 backoff: 5 minutes before retrying that provider
const BG_POLL_MS = 600_000;
const AUTO_COOLDOWN_SEC = 90;
const POPOVER_STALE_SEC = 180;
const MANUAL_COOLDOWN_SEC = 15;
const BACKOFF_SEC = 300;
const SNAPSHOT_KEY = "usage.snapshot";
const MODE_KEY = "usage.mode";
const LOADING_KEY = "usage.loading";
const LAST_ATTEMPT_KEY = "usage.last_attempt";

function pctMode() {
  return shared(MODE_KEY) === "used" ? "used" : "remaining";
}

function getSnapshot() {
  const s = shared(SNAPSHOT_KEY);
  return s && typeof s === "object" && Array.isArray(s.providers) ? s : null;
}

function severityColor(remainingPct, t) {
  if (remainingPct == null) return t.dim;
  if (remainingPct <= 15) return t.blocked;
  if (remainingPct <= 35) return t.working;
  return t.done;
}

function barTextColor(remainingPct, t) {
  if (remainingPct == null) return t.dim;
  if (remainingPct <= 15) return t.blocked;
  if (remainingPct <= 35) return t.working;
  return t.muted;
}

function formatReset(resetsAt) {
  if (!resetsAt) return "";
  let targetMs = null;
  if (typeof resetsAt === "number") {
    targetMs = resetsAt > 1e12 ? resetsAt : resetsAt * 1000;
  } else if (typeof resetsAt === "string") {
    const parsed = Date.parse(resetsAt);
    if (!Number.isNaN(parsed)) targetMs = parsed;
  }
  if (targetMs == null) return "";
  const diffSec = Math.max(0, Math.floor((targetMs - Date.now()) / 1000));
  if (diffSec < 60) return "soon";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hrs < 24) return remMins > 0 ? `${hrs}h ${remMins}m` : `${hrs}h`;
  const days = Math.floor(hrs / 24);
  const remHrs = hrs % 24;
  return remHrs > 0 ? `${days}d ${remHrs}h` : `${days}d`;
}

function formatAgo(unixSec) {
  if (!unixSec) return "";
  const diff = Math.max(0, Math.floor(Date.now() / 1000) - unixSec);
  if (diff < 15) return "just now";
  if (diff < 60) return `${diff}s ago`;
  const m = Math.floor(diff / 60);
  if (m < 60) return `${m}m ago`;
  return `${Math.floor(m / 60)}h ago`;
}

function tightestWindow(provider) {
  if (!provider?.windows?.length) return null;
  const primary = provider.windows.filter((w) => !w.secondary);
  const list = primary.length > 0 ? primary : provider.windows;
  return list.reduce((min, w) =>
    w.remaining_pct < min.remaining_pct ? w : min
  );
}

function mergeSnapshots(prev, next) {
  const now = Math.floor(Date.now() / 1000);
  const prevMap = new Map((prev?.providers ?? []).map((p) => [p.id, p]));
  const merged = next.providers.map((p) => {
    if (p.ok) return { ...p, stale: false, retry_after: null };
    const old = prevMap.get(p.id);
    if (p.error === "Backoff active" && old) return old;
    const retryAfter = now + BACKOFF_SEC;
    if (old?.ok) {
      return {
        ...old,
        stale: true,
        error: p.error || "Refresh failed",
        retry_after: retryAfter,
      };
    }
    return { ...p, retry_after: retryAfter };
  });
  return { fetched_at: next.fetched_at, providers: merged };
}

export default class UsageMod extends View {
  init(_props, cx) {
    this.part = props()?.part ?? "popover";
    this.width = 268;
    this.timer = null;
    this.nudgeTimer = null;
    this.paused = false;
    this.workingAddresses = new Set();

    if (this.part === "popover") {
      this.focus = cx.focus_handle();
      this.focus.focus();
    }

    if (checking()) return;

    const now = Math.floor(Date.now() / 1000);
    const snap = getSnapshot();
    const age = snap ? now - (snap.fetched_at || 0) : Infinity;

    if (this.part === "bar") {
      this.startPolling(cx);
      if (age > POPOVER_STALE_SEC) this.refresh(cx, false);
    } else if (this.part === "popover") {
      if (age > POPOVER_STALE_SEC) this.refresh(cx, false);
    }
  }

  startPolling(cx) {
    if (this.timer) return;
    this.paused = false;
    this.timer = cx.timer.every(BG_POLL_MS, (cx) => {
      if (window()?.visible === false) {
        this.timer = null;
        this.paused = true;
        return;
      }
      this.refresh(cx, false);
    });
  }

  observeAgents(cx) {
    if (this.part !== "bar" || checking()) return;
    const nowWorking = new Set();
    for (const a of agents()) {
      if (a.status === "working") nowWorking.add(a.address);
    }
    let finished = false;
    for (const addr of this.workingAddresses) {
      if (!nowWorking.has(addr)) finished = true;
    }
    this.workingAddresses = nowWorking;
    if (finished && !this.nudgeTimer) {
      // Wait 5s for the provider's quota counter to settle, then refresh if off cooldown
      this.nudgeTimer = cx.timer.after(5_000, (cx) => {
        this.nudgeTimer = null;
        if (window()?.visible !== false) this.refresh(cx, false);
      });
    }
  }

  refresh(cx, manual = true) {
    if (shared(LOADING_KEY)) return;
    const now = Math.floor(Date.now() / 1000);
    const lastAttempt = Number(shared(LAST_ATTEMPT_KEY) || 0);
    const minCooldown = manual ? MANUAL_COOLDOWN_SEC : AUTO_COOLDOWN_SEC;
    if (now - lastAttempt < minCooldown) return;

    // Skip providers currently in backoff unless user explicitly clicked refresh
    const snap = getSnapshot();
    const skip = [];
    if (!manual && snap?.providers) {
      for (const p of snap.providers) {
        if (p.retry_after && p.retry_after > now) skip.push(p.id);
      }
    }

    setShared(LAST_ATTEMPT_KEY, now);
    setShared(LOADING_KEY, true);
    cx.spawn(async (cx) => {
      try {
        const script = `${appHome()}/mods/usage/collect.py`;
        const args = [script];
        if (skip.length > 0) args.push("--skip", skip.join(","));
        const res = await exec("python3", args, { timeout: 25_000 });
        if (res.code === 0 && res.stdout.trim()) {
          const parsed = JSON.parse(res.stdout);
          if (parsed && Array.isArray(parsed.providers)) {
            setShared(SNAPSHOT_KEY, mergeSnapshots(getSnapshot(), parsed));
          }
        }
      } catch {
        // Keep existing cached snapshot on transient failure
      } finally {
        setShared(LOADING_KEY, false);
        cx.notify();
      }
    });
  }

  openPopover() {
    openOverlay({
      mod: "usage",
      kind: "popup",
      width: 356,
      height: 448,
      props: { part: "popover" },
    });
  }

  renderBar(t) {
    const snap = getSnapshot();
    const loading = Boolean(shared(LOADING_KEY));
    const mode = pctMode();
    const narrow = this.width < 110;
    const providers = snap?.providers ?? [];

    if (narrow) {
      let worst = null;
      for (const p of providers) {
        const tw = tightestWindow(p);
        if (tw && (worst === null || tw.remaining_pct < worst)) {
          worst = tw.remaining_pct;
        }
      }
      const dotColor = worst !== null && worst <= 35 ? severityColor(worst, t) : null;
      return h_flex()
        .id("usage-bar-root")
        .size_full()
        .items_center()
        .justify_center()
        .border_t(1)
        .border_color(t.border)
        .on_size_change((size, cx) => {
          if (Math.abs(size.width - this.width) > 2) {
            this.width = size.width;
            cx.notify();
          }
        })
        .child(
          h_flex()
            .id("usage-rail-btn")
            .size(26)
            .relative()
            .items_center()
            .justify_center()
            .rounded(7)
            .text_color(t.dim)
            .hover((s) => s.bg(t.hover).text_color(t.foreground))
            .cursor_pointer()
            .tooltip("Subscription usage")
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click(() => this.openPopover())
            .child(svg("mods/usage/gauge.svg").size(14).flex_none())
            .when(Boolean(dotColor), (el) =>
              el.child(
                div()
                  .absolute()
                  .top(3)
                  .right(3)
                  .size(5)
                  .rounded_full()
                  .bg(dotColor)
              )
            )
        );
    }

    const items = providers.map((p) => {
      const tw = tightestWindow(p);
      let label = "–";
      let color = t.dim;
      if (!p.ok && !tw) {
        label = "!";
        color = t.blocked;
      } else if (tw) {
        const val = mode === "used" ? tw.used_pct : tw.remaining_pct;
        label = `${Math.round(val)}%`;
        color = barTextColor(tw.remaining_pct, t);
      } else if (p.plan) {
        label = p.plan;
        color = t.dim;
      } else if (p.status_text) {
        label = "OK";
        color = t.done;
      }
      return h_flex()
        .gap(4)
        .items_center()
        .child(image(p.icon).size(12).flex_none())
        .child(div().text_size(11.5).font_medium().text_color(color).child(label));
    });

    return h_flex()
      .id("usage-bar-root")
      .size_full()
      .px(8)
      .items_center()
      .border_t(1)
      .border_color(t.border)
      .on_size_change((size, cx) => {
        if (Math.abs(size.width - this.width) > 2) {
          this.width = size.width;
          cx.notify();
        }
      })
      .child(
        h_flex()
          .id("usage-bar-btn")
          .h(24)
          .w_full()
          .px(6)
          .gap(10)
          .items_center()
          .justify_between()
          .rounded(6)
          .hover((s) => s.bg(t.hover))
          .cursor_pointer()
          .tooltip("View subscription usage & limits")
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click(() => this.openPopover())
          .child(
            h_flex()
              .gap(10)
              .items_center()
              .min_w(0)
              .when(items.length > 0, (el) => el.children(items))
              .when(items.length === 0, (el) =>
                el
                  .child(svg("mods/usage/gauge.svg").size(13).flex_none().text_color(t.dim))
                  .child(
                    div()
                      .text_size(11.5)
                      .text_color(t.dim)
                      .child(loading ? "Checking usage…" : "Usage")
                  )
              )
          )
          .child(
            loading
              ? svg("mods/workspace-chrome/spinner.svg")
                  .size(11)
                  .flex_none()
                  .text_color(t.dim)
                  .spin(900)
              : svg("mods/workspace-chrome/chevron-right.svg")
                  .size(12)
                  .flex_none()
                  .text_color(t.dim)
          )
      );
  }

  renderWindowRow(w, mode, t, slim = false) {
    const val = mode === "used" ? w.used_pct : w.remaining_pct;
    const fill = Math.max(0, Math.min(100, val));
    const color = severityColor(w.remaining_pct, t);
    const reset = formatReset(w.resets_at);
    const pctText = `${Math.round(val)}%`;

    return v_flex()
      .gap(slim ? 3 : 4)
      .child(
        h_flex()
          .items_center()
          .justify_between()
          .gap(8)
          .child(
            div()
              .text_size(slim ? 11 : 11.5)
              .text_color(slim ? t.dim : t.muted)
              .child(w.label)
          )
          .child(
            h_flex()
              .gap(6)
              .items_center()
              .when(Boolean(reset), (el) =>
                el.child(
                  div()
                    .text_size(10.5)
                    .text_color(t.dim)
                    .child(`↻ ${reset}`)
                )
              )
              .child(
                div()
                  .text_size(slim ? 11 : 11.5)
                  .font_semibold()
                  .text_color(color)
                  .child(pctText)
              )
          )
      )
      .child(
        h_flex()
          .h(slim ? 4 : 5)
          .w_full()
          .rounded_full()
          .bg(t.hover)
          .overflow_hidden()
          .when(fill > 0, (el) =>
            el.child(div().h_full().flex_grow(fill).rounded_full().bg(color))
          )
          .when(fill < 100, (el) =>
            el.child(div().h_full().flex_grow(100 - fill))
          )
      );
  }

  renderProviderCard(p, mode, t) {
    const windows = p.windows ?? [];
    const primary = windows.filter((w) => !w.secondary);
    const secondary = windows.filter((w) => w.secondary);
    // Show secondary windows as full slim bars only if used (< 99.5% remaining),
    // otherwise collapse untouched pools into a compact single summary line.
    const activeSecondary = secondary.filter((w) => w.remaining_pct < 99.5);
    const untouchedSecondary = secondary.filter((w) => w.remaining_pct >= 99.5);

    return v_flex()
      .p(10)
      .gap(8)
      .rounded(8)
      .bg(t.surface)
      .border(1)
      .border_color(t.border)
      .child(
        h_flex()
          .items_center()
          .justify_between()
          .gap(8)
          .child(
            h_flex()
              .gap(7)
              .items_center()
              .child(image(p.icon).size(15).flex_none())
              .child(
                div()
                  .text_size(12.5)
                  .font_semibold()
                  .text_color(t.foreground)
                  .child(p.name)
              )
              .when(Boolean(p.plan), (el) =>
                el.child(
                  div()
                    .px(5)
                    .py(1)
                    .rounded(4)
                    .bg(t.hover)
                    .text_size(10)
                    .text_color(t.dim)
                    .child(p.plan)
                )
              )
          )
          .when(Boolean(p.stale), (el) =>
            el.child(
              div()
                .text_size(10.5)
                .text_color(t.working)
                .child("cached")
            )
          )
      )
      .when(!p.ok && windows.length === 0, (el) =>
        el.child(
          div()
            .text_size(11.5)
            .text_color(t.blocked)
            .child(p.error || "Unavailable")
        )
      )
      .when(primary.length > 0, (el) =>
        el.child(
          v_flex()
            .gap(7)
            .children(primary.map((w) => this.renderWindowRow(w, mode, t, false)))
        )
      )
      .when(activeSecondary.length > 0, (el) =>
        el.child(
          v_flex()
            .gap(6)
            .pt(2)
            .border_t(1)
            .border_color(t.border)
            .children(activeSecondary.map((w) => this.renderWindowRow(w, mode, t, true)))
        )
      )
      .when(untouchedSecondary.length > 0, (el) =>
        el.child(
          h_flex()
            .pt(2)
            .border_t(1)
            .border_color(t.border)
            .items_center()
            .justify_between()
            .child(
              div()
                .text_size(11)
                .text_color(t.dim)
                .child(untouchedSecondary.map((w) => w.label).join(" · "))
            )
            .child(
              div()
                .text_size(11)
                .font_medium()
                .text_color(t.done)
                .child(mode === "used" ? "0% used" : "100% left")
            )
        )
      )
      .when(Boolean(p.status_text) && windows.length === 0, (el) =>
        el.child(
          h_flex()
            .gap(6)
            .items_center()
            .child(
              div()
                .size(6)
                .rounded_full()
                .bg(p.status_text.includes("reached") ? t.blocked : t.done)
            )
            .child(
              div()
                .text_size(11.5)
                .text_color(t.muted)
                .child(p.status_text)
            )
        )
      )
      .when(Boolean(p.note), (el) =>
        el.child(div().text_size(11).text_color(t.dim).child(p.note))
      );
  }

  renderPopover(t) {
    const snap = getSnapshot();
    const loading = Boolean(shared(LOADING_KEY));
    const mode = pctMode();
    const providers = snap?.providers ?? [];
    const overlayId = props()?.overlay;

    const modeBtn = (value, label) =>
      h_flex()
        .id(`usage-mode-${value}`)
        .px(7)
        .h(20)
        .items_center()
        .rounded(5)
        .text_size(11)
        .cursor_pointer()
        .when(mode === value, (el) => el.bg(t.selected))
        .text_color(mode === value ? t.foreground : t.dim)
        .hover((s) => s.text_color(t.foreground))
        .on_click(() => setShared(MODE_KEY, value))
        .child(label);

    return v_flex()
      .id("usage-popover-root")
      .size_full()
      .bg(t.popover)
      .p(12)
      .gap(10)
      .text_color(t.foreground)
      .track_focus(this.focus)
      .on_key_down((e, cx) => {
        if (e.key === "r" && !e.modifiers?.control && !e.modifiers?.platform) {
          this.refresh(cx);
        }
      })
      .child(
        h_flex()
          .flex_none()
          .items_center()
          .justify_between()
          .gap(8)
          .child(
            h_flex()
              .gap(6)
              .items_center()
              .child(
                div()
                  .text_size(13)
                  .font_semibold()
                  .text_color(t.foreground)
                  .child("Subscription Usage")
              )
              .when(Boolean(snap?.fetched_at), (el) =>
                el.child(
                  div()
                    .text_size(11)
                    .text_color(t.dim)
                    .child(formatAgo(snap.fetched_at))
                )
              )
          )
          .child(
            h_flex()
              .gap(4)
              .items_center()
              .child(
                h_flex()
                  .p(2)
                  .rounded(6)
                  .bg(t.hover)
                  .child(modeBtn("remaining", "Left"))
                  .child(modeBtn("used", "Used"))
              )
              .child(
                h_flex()
                  .id("usage-refresh")
                  .size(24)
                  .items_center()
                  .justify_center()
                  .rounded(6)
                  .text_color(t.dim)
                  .hover((s) => s.bg(t.hover).text_color(t.foreground))
                  .cursor_pointer()
                  .tooltip("Refresh (r)")
                  .on_click((_e, cx) => this.refresh(cx))
                  .child(
                    loading
                      ? svg("mods/workspace-chrome/spinner.svg")
                          .size(13)
                          .flex_none()
                          .spin(900)
                      : svg("mods/usage/refresh.svg").size(13).flex_none()
                  )
              )
              .when(Boolean(overlayId), (el) =>
                el.child(
                  h_flex()
                    .id("usage-close")
                    .size(24)
                    .items_center()
                    .justify_center()
                    .rounded(6)
                    .text_color(t.dim)
                    .hover((s) => s.bg(t.hover).text_color(t.foreground))
                    .cursor_pointer()
                    .tooltip("Close (Esc)")
                    .on_click(() => closeOverlay(overlayId))
                    .child(svg("mods/workspace-chrome/x.svg").size(13).flex_none())
                )
              )
          )
      )
      .child(
        v_flex()
          .id("usage-cards")
          .flex_1()
          .min_h(0)
          .gap(8)
          .overflow_y_scrollbar()
          .when(providers.length > 0, (el) =>
            el.children(providers.map((p) => this.renderProviderCard(p, mode, t)))
          )
          .when(providers.length === 0, (el) =>
            el.child(
              h_flex()
                .p(16)
                .gap(8)
                .items_center()
                .justify_center()
                .text_size(12)
                .text_color(t.dim)
                .when(loading || !snap, (el) =>
                  el
                    .child(
                      svg("mods/workspace-chrome/spinner.svg")
                        .size(14)
                        .flex_none()
                        .spin(900)
                    )
                    .child("Loading subscription quotas…")
                )
                .when(!loading && Boolean(snap), (el) =>
                  el.child("No signed-in subscriptions found.")
                )
            )
          )
      );
  }

  render(cx) {
    if (this.part === "bar") {
      this.observeAgents(cx);
      if (this.paused && window()?.visible) {
        this.startPolling(cx);
        this.refresh(cx, false);
      }
    }
    const t = theme();
    return this.part === "bar" ? this.renderBar(t) : this.renderPopover(t);
  }
}
