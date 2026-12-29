// Signed-out people go to /login (with where they were headed); signed-in people skip /login and /signup.
// /invite/<id> and /oauth handle both states themselves; /privacy, /terms, and /docs are for everyone. The demo build has no
// accounts to sign in to: a signed-out visitor enters the demo household, wherever they arrive.
export default defineNuxtRouteMiddleware(async (to) => {
  if (isOpenPage(to.path)) return
  const loggedIn = await sessionKnown()
  if (useDemoBuild()) {
    if (!loggedIn) await enterDemo()
    return isSignInPage(to.path) ? navigateTo("/") : undefined
  }
  if (isSignInPage(to.path)) {
    // The two-factor step happens while signed out, and a finished sign-in lands here with a `redirect`.
    if (loggedIn && to.query.step !== "2fa") return navigateTo(safeRedirect(to.query.redirect))
    return
  }
  if (!loggedIn) return navigateTo({ path: "/login", query: to.fullPath === "/" ? {} : { redirect: to.fullPath } })
})

