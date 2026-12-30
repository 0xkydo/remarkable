export interface SettleInPageArgs {
  maxMs: number;
  domIdleMs: number;
  scrollToLoad: boolean;
  imageTimeoutMs: number;
}

export interface SettleInPageResult {
  scrolled: boolean;
  imagesTotal: number;
  imagesPending: number;
  imagesTimedOut: number;
  domIdleReached: boolean;
  elapsedMs: number;
}

/**
 * Runs inside the page. Self-contained on purpose: Playwright serializes this
 * function's source, so it must not capture anything from the module scope.
 *
 * Settling is deliberately bounded and optimistic: it waits for what is
 * observable (scroll-triggered images, DOM quiet) instead of trusting
 * `networkidle`, which never fires on pages with a websocket or a poller.
 */
export async function settleInPage(args: SettleInPageArgs): Promise<SettleInPageResult> {
  const started = performance.now();
  const deadline = started + args.maxMs;
  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  const remaining = () => Math.max(0, deadline - performance.now());

  let scrolled = false;
  if (args.scrollToLoad) {
    scrolled = true;
    const step = Math.max(200, Math.round(window.innerHeight * 0.8));
    const maxSteps = 400;
    for (let i = 0, y = 0; i < maxSteps && remaining() > 150; i++) {
      const height = Math.max(document.body?.scrollHeight ?? 0, document.documentElement.scrollHeight);
      if (y > height) break;
      window.scrollTo(0, y);
      y += step;
      await sleep(40);
    }
    window.scrollTo(0, 0);
    await sleep(60);
  }

  const images = Array.from(document.images);
  let imagesTimedOut = 0;
  await Promise.all(
    images.map(
      (img) =>
        new Promise<void>((resolve) => {
          if (img.complete) return resolve();
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            resolve();
          };
          img.addEventListener("load", finish, { once: true });
          img.addEventListener("error", finish, { once: true });
          const wait = Math.max(0, Math.min(args.imageTimeoutMs, remaining()));
          setTimeout(() => {
            if (!img.complete) imagesTimedOut += 1;
            finish();
          }, wait);
        }),
    ),
  );

  await Promise.all(
    images.map(async (img) => {
      if (!img.complete || img.naturalWidth === 0) return;
      if (typeof img.decode !== "function") return;
      await Promise.race([img.decode().catch(() => undefined), sleep(Math.min(1000, remaining()))]);
    }),
  );

  let domIdleReached = false;
  await new Promise<void>((resolve) => {
    let lastMutation = performance.now();
    const observer = new MutationObserver(() => {
      lastMutation = performance.now();
    });
    try {
      observer.observe(document.documentElement, {
        subtree: true,
        childList: true,
        attributes: true,
        characterData: true,
      });
    } catch {
      domIdleReached = true;
      return resolve();
    }
    const tick = () => {
      if (performance.now() >= deadline) return finish();
      if (performance.now() - lastMutation >= args.domIdleMs) {
        domIdleReached = true;
        return finish();
      }
      setTimeout(tick, 40);
    };
    const finish = () => {
      observer.disconnect();
      resolve();
    };
    tick();
  });

  return {
    scrolled,
    imagesTotal: images.length,
    imagesPending: images.filter((img) => !img.complete).length,
    imagesTimedOut,
    domIdleReached,
    elapsedMs: Math.round(performance.now() - started),
  };
}
