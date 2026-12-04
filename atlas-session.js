// Shared login-session helpers for the Atlas pages.
//
// The real login session is the Supabase Auth session that supabase-js keeps in
// localStorage (key "sb-<project>-auth-token"). The database only returns a seller's
// own rows for a valid session, so faking `atlas_auth` in the browser gets nothing.
(function () {
  function clearAtlasSession() {
    try {
      localStorage.removeItem('atlas_auth');
      Object.keys(localStorage).forEach(function (k) {
        if (/^sb-.+-auth-token$/.test(k)) localStorage.removeItem(k);
      });
    } catch (e) { /* storage blocked: nothing to clear */ }
  }

  // Signs out (on the server too, when a Supabase client is given) and goes to login.
  async function atlasLogout(client) {
    try {
      if (client && client.auth) await client.auth.signOut();
    } catch (e) { /* already signed out */ }
    clearAtlasSession();
    window.location.href = 'login.html';
  }

  // Call right after creating a Supabase client. Returns the session, or sends the
  // visitor to the login page when there is none (or it can no longer be refreshed).
  async function atlasRequireSession(client) {
    try {
      const result = await client.auth.getSession();
      if (result && result.data && result.data.session) return result.data.session;
    } catch (e) { /* fall through to login */ }
    clearAtlasSession();
    window.location.href = 'login.html';
    return null;
  }

  window.atlasClearSession = clearAtlasSession;
  window.atlasLogout = atlasLogout;
  window.atlasRequireSession = atlasRequireSession;
})();
