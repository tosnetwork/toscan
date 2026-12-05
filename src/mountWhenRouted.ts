import type { App } from "vue";
import type { Router } from "vue-router";

/**
 * Mount once the first navigation has settled. Before that the route is the
 * router's start location, so route-dependent markup (such as the header
 * search, hidden on the home page) would render, take input, and then be
 * removed. A failed first navigation still mounts, so its error can show.
 */
export async function mountWhenRouted(app: App, router: Router, selector: string): Promise<void> {
  try {
    await router.isReady();
  } catch (error) {
    console.error("TOSCAN initial navigation failed", error);
  }
  app.mount(selector);
}
