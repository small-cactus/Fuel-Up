export const COUNTER_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  <title>Fuel Up 1.0.6 — Installs</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #fafafa;
      --fg: #111113;
      --muted: rgba(17, 17, 19, 0.45);
      --accent: #ff6b14;
      --pulse: rgba(255, 107, 20, 0.22);
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #0b0b0d;
        --fg: #f5f5f7;
        --muted: rgba(245, 245, 247, 0.45);
        --accent: #ff7a26;
        --pulse: rgba(255, 122, 38, 0.28);
      }
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    html, body {
      height: 100%;
      background: var(--bg);
      color: var(--fg);
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Display", "SF Pro Text", system-ui, sans-serif;
      -webkit-font-smoothing: antialiased;
    }
    main {
      min-height: 100%;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      padding: 24px;
      text-align: center;
      gap: 14px;
    }
    .label {
      font-size: 14px;
      font-weight: 600;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      color: var(--muted);
    }
    .count {
      font-size: clamp(72px, 22vw, 180px);
      font-weight: 700;
      letter-spacing: -0.04em;
      line-height: 1;
      font-variant-numeric: tabular-nums;
      transition: transform 280ms cubic-bezier(0.22, 1, 0.36, 1), color 280ms ease;
    }
    .count.bump {
      transform: scale(1.06);
      color: var(--accent);
    }
    .status {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      font-size: 13px;
      font-weight: 500;
      color: var(--muted);
      margin-top: 4px;
    }
    .dot {
      width: 7px;
      height: 7px;
      border-radius: 999px;
      background: #34c759;
      box-shadow: 0 0 0 0 rgba(52, 199, 89, 0.5);
      animation: breathe 2.4s ease-in-out infinite;
    }
    .dot.err {
      background: #ff3b30;
      animation: none;
    }
    @keyframes breathe {
      0%, 100% { box-shadow: 0 0 0 0 rgba(52, 199, 89, 0.45); }
      50% { box-shadow: 0 0 0 6px rgba(52, 199, 89, 0); }
    }
  </style>
</head>
<body>
  <main>
    <div class="label">Fuel Up 1.0.6 Installs</div>
    <div id="count" class="count">&mdash;</div>
    <div class="status">
      <span id="dot" class="dot"></span>
      <span id="meta">Connecting...</span>
    </div>
  </main>
  <script>
    const ENDPOINT = location.protocol === 'file:'
      ? 'https://fuel-up-api-alpha.antmannacho.workers.dev/v1/install-count'
      : '/v1/install-count';
    const POLL_MS = 15000;

    const countEl = document.getElementById('count');
    const dotEl = document.getElementById('dot');
    const metaEl = document.getElementById('meta');

    let displayed = null;
    let animFrame = null;

    function animateTo(target) {
      if (displayed === null) {
        displayed = target;
        countEl.textContent = target.toLocaleString();
        document.title = target.toLocaleString() + ' — Fuel Up';
        return;
      }
      if (target === displayed) return;

      const start = displayed;
      const delta = target - start;
      const duration = Math.min(700, Math.max(250, Math.abs(delta) * 140));
      const t0 = performance.now();

      if (delta > 0) {
        countEl.classList.add('bump');
        setTimeout(() => countEl.classList.remove('bump'), 450);
      }

      if (animFrame) cancelAnimationFrame(animFrame);
      function step(now) {
        const p = Math.min(1, (now - t0) / duration);
        const eased = 1 - Math.pow(1 - p, 3);
        const val = Math.round(start + delta * eased);
        countEl.textContent = val.toLocaleString();
        if (p < 1) {
          animFrame = requestAnimationFrame(step);
        } else {
          displayed = target;
          countEl.textContent = target.toLocaleString();
          document.title = target.toLocaleString() + ' — Fuel Up';
        }
      }
      animFrame = requestAnimationFrame(step);
    }

    async function refresh() {
      try {
        const res = await fetch(ENDPOINT, { cache: 'no-store' });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const data = await res.json();
        if (typeof data.count === 'number') {
          animateTo(data.count);
          dotEl.classList.remove('err');
          metaEl.textContent = 'Live · ' + new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' });
        }
      } catch (err) {
        dotEl.classList.add('err');
        metaEl.textContent = 'Retrying...';
      }
    }

    refresh();
    setInterval(() => {
      if (!document.hidden) refresh();
    }, POLL_MS);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) refresh();
    });
  </script>
</body>
</html>
`;
