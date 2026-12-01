/* GRID//NODE // USAGE EVENTS
 *
 * First-party, privacy-clean visit tracking. Fire-and-forget by design:
 * every failure path is silent, so this module can never break the app.
 * No cookies, no IPs, no fingerprinting. session_id is a random UUID kept
 * in sessionStorage; user_id links only when the visitor is signed in.
 *
 * Automatic events: session_start (once per tab session), page_view.
 * Funnel events: any element with data-usage="event_name" sends that event
 * on click (delegated, passive). Manual: window.GN_USAGE.track(event, extra).
 */
(() => {
  'use strict';

  try {
    const SUPABASE_URL = 'https://quwbmhxgteyykujydvii.supabase.co';
    const ANON_KEY = 'sb_publishable_rWPuL8wGfe2zok4cYNENng_L6n2Qttu';
    const ENDPOINT = SUPABASE_URL + '/rest/v1/usage_events';
    const RPC_ENDPOINT = SUPABASE_URL + '/rest/v1/rpc/track_usage_event';
    const AUTH_TOKEN_KEY = 'sb-quwbmhxgteyykujydvii-auth-token';
    const SID_KEY = 'gn_usage_sid';

    let sid = null;
    let isNewSession = false;
    try {
      sid = sessionStorage.getItem(SID_KEY);
      if (!sid) {
        isNewSession = true;
        sid = (typeof crypto !== 'undefined' && crypto.randomUUID)
          ? crypto.randomUUID()
          : 'sid-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
        sessionStorage.setItem(SID_KEY, sid);
      }
    } catch (e) {
      sid = 'nosession';
      isNewSession = true;
    }

    function storedAuthSession() {
      /* The durable synchronous evidence of a cloud session is the
       * Supabase JS persisted auth token (the same key pattern the app
       * itself scans in gridnode-app.js). Scan by pattern, not only the
       * exact key, and tolerate the stored session being nested. */
      try {
        let raw = localStorage.getItem(AUTH_TOKEN_KEY);
        if (!raw) {
          const keys = Object.keys(localStorage);
          for (let i = 0; i < keys.length; i++) {
            if (/^sb-.*-auth-token$/.test(keys[i])) { raw = localStorage.getItem(keys[i]); break; }
          }
        }
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' ? parsed : null;
      } catch (e) {
        return null;
      }
    }

    function signedInUserId() {
      const parsed = storedAuthSession();
      if (!parsed) return null;
      const user = parsed.user
        || (parsed.currentSession && parsed.currentSession.user)
        || (parsed.session && parsed.session.user);
      const id = user && user.id;
      return typeof id === 'string' && id.length >= 8 ? id : null;
    }

    function storedAccessToken() {
      const parsed = storedAuthSession();
      if (!parsed) return null;
      const session = parsed.currentSession || parsed.session || parsed;
      const token = session && session.access_token;
      return typeof token === 'string' && token.length >= 16 ? token : null;
    }

    function referrerHost() {
      try {
        return document.referrer ? new URL(document.referrer).hostname.slice(0, 128) : '';
      } catch (e) {
        return '';
      }
    }

    function appVersion() {
      try {
        const v = window.GN_VERSION || {};
        return String(v.semver || v.build || '').slice(0, 32);
      } catch (e) {
        return '';
      }
    }

    function basePayload() {
      return {
        session_id: String(sid).slice(0, 128),
        user_id: signedInUserId(),
        event: '',
        path: String(location.pathname || '/').slice(0, 256),
        host: String(location.hostname || '').slice(0, 128),
        lang: String((document.documentElement && document.documentElement.lang) || '').slice(0, 16),
        referrer_host: referrerHost(),
        app_version: appVersion()
      };
    }

    function directInsert(payload) {
      fetch(ENDPOINT, {
        method: 'POST',
        headers: {
          apikey: ANON_KEY,
          Authorization: 'Bearer ' + ANON_KEY,
          'Content-Type': 'application/json',
          Prefer: 'return=minimal'
        },
        body: JSON.stringify(payload),
        keepalive: true
      }).catch(() => { /* silent: tracking must never surface errors */ });
    }

    function send(eventName, extra) {
      try {
        const name = String(eventName || '').slice(0, 64);
        if (!name) return;
        const payload = basePayload();
        payload.event = name;
        if (extra && typeof extra === 'object') {
          // Allow only the known optional string fields; never user_id/session_id.
          if (typeof extra.path === 'string') payload.path = extra.path.slice(0, 256);
          if (typeof extra.lang === 'string') payload.lang = extra.lang.slice(0, 16);
          if (typeof extra.auth_method === 'string') payload.auth_method = extra.auth_method.slice(0, 32);
        }
        /* Identified events go through track_usage_event, which derives
         * the user id from this session's JWT server-side; the id in the
         * direct-insert payload is self-asserted and forgeable with the
         * public key (audit finding 6). The RPC ships in a migration that
         * may not be applied yet, so any RPC failure falls back to the
         * direct insert, which keeps working against the current schema. */
        const token = payload.user_id ? storedAccessToken() : null;
        if (!token) { directInsert(payload); return; }
        const rpcBody = {
          p_session_id: payload.session_id,
          p_event: payload.event,
          p_path: payload.path,
          p_host: payload.host,
          p_lang: payload.lang,
          p_referrer_host: payload.referrer_host,
          p_app_version: payload.app_version,
          p_auth_method: typeof payload.auth_method === 'string' ? payload.auth_method : null
        };
        fetch(RPC_ENDPOINT, {
          method: 'POST',
          headers: {
            apikey: ANON_KEY,
            Authorization: 'Bearer ' + token,
            'Content-Type': 'application/json',
            Prefer: 'return=minimal'
          },
          body: JSON.stringify(rpcBody),
          keepalive: true
        }).then((res) => {
          if (!res || !res.ok) directInsert(payload);
        }).catch(() => { directInsert(payload); });
      } catch (e) {
        /* silent */
      }
    }

    window.GN_USAGE = {
      track(eventName, extra) { gatedSend(eventName, extra); }
    };

    /* Privacy: never track before the user accepts the legal modal.
     * Local-only sessions are also excluded — "your data stays on this device". */
    function legalAccepted() {
      try { return !!localStorage.getItem('gn_legal_accept_v1'); } catch (e) { return false; }
    }
    function isLocalOnly() {
      /* Cloud evidence wins: a stored Supabase auth session means this
       * visitor is a signed-in cloud user. activateSession() persists
       * gn_session_v2 for LOCAL sessions only, so a missing record is the
       * normal state for cloud users, never proof of a local session.
       * (The previous read, !JSON.parse(s).cloud, matched a session shape
       * the app no longer writes: the local record is {type:'local',...}
       * with no .cloud field, and cloud sessions write no record at all,
       * so every visitor classified as local-only and the flow went silent.) */
      if (signedInUserId()) return false;
      try {
        const s = localStorage.getItem('gn_session_v2');
        if (!s) return true;
        const parsed = JSON.parse(s);
        if (!parsed || typeof parsed !== 'object') return true;
        if (parsed.type === 'local') return true;
        if (parsed.cloud) return false;
        if (parsed.type && parsed.type !== 'local') return false;
        return true;
      } catch (e) { return true; }
    }
    function gatedSend(name, extra) {
      if (!legalAccepted() || isLocalOnly()) return;
      send(name, extra);
    }

    if (isNewSession) gatedSend('session_start');
    gatedSend('page_view');

    document.addEventListener('click', (ev) => {
      try {
        const target = ev.target && ev.target.closest ? ev.target.closest('[data-usage]') : null;
        if (target) gatedSend(target.getAttribute('data-usage'));
      } catch (e) { /* silent */ }
    }, { passive: true });
  } catch (e) {
    /* The entire module is optional; never let it throw. */
  }
})();
