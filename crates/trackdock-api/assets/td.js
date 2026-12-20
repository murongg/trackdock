(function (w, d) {
  'use strict';
  if (w.__tdLoaded) return;
  w.__tdLoaded = true;

  var cfg = {
    clientId: '',
    apiUrl: '',
    trackScreenViews: false,
    trackOutgoingLinks: false,
    trackAttributes: false,
    globalProperties: {},
  };
  var profileId;
  var lastPath;
  var listenersBound = false;

  function scriptEl() {
    return (
      d.currentScript ||
      d.querySelector('script[data-client-id][src*="td.js"],script[data-client-id][src*="op1.js"]')
    );
  }

  function defaultEndpoint() {
    try {
      var s = scriptEl();
      if (s && s.src) return new URL('/e', s.src).toString();
    } catch (_) {}
    return '/e';
  }

  function readUtm() {
    var out = {};
    try {
      var p = new URLSearchParams(w.location.search);
      var map = {
        utm_source: 'utmSource',
        utm_medium: 'utmMedium',
        utm_campaign: 'utmCampaign',
        utm_term: 'utmTerm',
        utm_content: 'utmContent',
      };
      for (var k in map) {
        var v = p.get(k);
        if (v) out[map[k]] = v;
      }
    } catch (_) {}
    return out;
  }

  function send(envelope) {
    if (!cfg.clientId) return;
    envelope.clientId = cfg.clientId;
    var url = (cfg.apiUrl || defaultEndpoint()).replace(/\/$/, '');
    var body = JSON.stringify(envelope);
    try {
      if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
        var blob = new Blob([body], { type: 'text/plain;charset=UTF-8' });
        if (navigator.sendBeacon(url, blob)) return;
      }
      fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
        body: body,
        keepalive: true,
        credentials: 'omit',
      }).catch(function () {});
    } catch (_) {}
  }

  function mergeProps(props) {
    var out = {};
    var k;
    for (k in cfg.globalProperties) out[k] = cfg.globalProperties[k];
    if (props && typeof props === 'object') {
      for (k in props) out[k] = props[k];
    }
    return out;
  }

  function basePayload(extra) {
    var utm = readUtm();
    var p = {
      profileId: profileId,
      path: w.location ? w.location.pathname : '/',
      origin: w.location ? w.location.origin : '',
      referrer: d.referrer || '',
      utmSource: utm.utmSource,
      utmMedium: utm.utmMedium,
      utmCampaign: utm.utmCampaign,
      utmTerm: utm.utmTerm,
      utmContent: utm.utmContent,
      timestamp: Date.now(),
    };
    if (extra) {
      for (var k in extra) p[k] = extra[k];
    }
    return p;
  }

  function track(name, props) {
    if (!name) return;
    send({
      type: 'track',
      payload: basePayload({ name: String(name), properties: mergeProps(props) }),
    });
  }

  function screenView(path, props) {
    var target = path || (w.location ? w.location.pathname : '/');
    lastPath = target;
    send({
      type: 'track',
      payload: basePayload({ name: 'screen_view', path: target, properties: mergeProps(props) }),
    });
  }

  function identify(idOrTraits, traits) {
    var t =
      typeof idOrTraits === 'string'
        ? Object.assign({}, traits || {}, { profileId: idOrTraits })
        : idOrTraits || {};
    if (!t.profileId) return;
    profileId = String(t.profileId);
    send({
      type: 'identify',
      payload: {
        profileId: profileId,
        email: t.email,
        firstName: t.firstName,
        lastName: t.lastName,
        avatar: t.avatar,
        timestamp: Date.now(),
        properties: mergeProps(t.properties),
      },
    });
  }

  function bindAutoListeners() {
    if (listenersBound) return;
    listenersBound = true;

    if (cfg.trackScreenViews) {
      screenView();
      var check = function () {
        var cur = w.location ? w.location.pathname : '/';
        if (cur !== lastPath) screenView(cur);
      };
      if (w.history && w.history.pushState) {
        var origPush = w.history.pushState.bind(w.history);
        w.history.pushState = function () {
          origPush.apply(w.history, arguments);
          check();
        };
      }
      w.addEventListener('popstate', check);
    }

    if (cfg.trackOutgoingLinks || cfg.trackAttributes) {
      d.addEventListener(
        'click',
        function (ev) {
          var target = ev.target;
          if (!target || !target.closest) return;
          if (cfg.trackAttributes) {
            var trackedEl = target.closest('[data-track]');
            if (trackedEl) {
              var evName = trackedEl.getAttribute('data-track');
              if (evName) {
                var attrs = {};
                for (var i = 0; i < trackedEl.attributes.length; i++) {
                  var a = trackedEl.attributes[i];
                  if (a.name.indexOf('data-track-') === 0) {
                    attrs[a.name.slice(11)] = a.value;
                  }
                }
                track(evName, attrs);
              }
            }
          }
          if (cfg.trackOutgoingLinks) {
            var anchor = target.closest('a[href]');
            if (anchor && anchor.getAttribute('href')) {
              try {
                var u = new URL(anchor.getAttribute('href'), w.location.href);
                if (u.origin !== w.location.origin && (u.protocol === 'http:' || u.protocol === 'https:')) {
                  track('link_out', { href: u.href, host: u.host });
                }
              } catch (_) {}
            }
          }
        },
        true
      );
    }
  }

  function dispatch(cmd, a, b, c) {
    if (cmd === 'init' && a && typeof a === 'object') {
      if (a.clientId) cfg.clientId = String(a.clientId);
      if (a.apiUrl) cfg.apiUrl = String(a.apiUrl);
      if (a.trackScreenViews) cfg.trackScreenViews = true;
      if (a.trackOutgoingLinks) cfg.trackOutgoingLinks = true;
      if (a.trackAttributes) cfg.trackAttributes = true;
      if (a.globalProperties) cfg.globalProperties = Object.assign({}, cfg.globalProperties, a.globalProperties);
      bindAutoListeners();
    } else if (cmd === 'track') {
      track(a, b);
    } else if (cmd === 'screenView') {
      screenView(a, b);
    } else if (cmd === 'identify') {
      identify(a, b);
    } else if (cmd === 'alias') {
      if (a) {
        profileId = String(a);
        send({ type: 'alias', payload: { profileId: profileId, deviceId: b, timestamp: Date.now() } });
      }
    } else if (cmd === 'increment' || cmd === 'decrement') {
      if (a) {
        send({
          type: cmd,
          payload: { profileId: profileId, property: String(a), value: typeof b === 'number' ? b : 1, timestamp: Date.now() },
        });
      }
    } else if (cmd === 'revenue') {
      send({
        type: 'revenue',
        payload: basePayload({
          name: '$revenue',
          revenue: Number(a) || 0,
          currency: (b || 'USD').toUpperCase(),
          properties: mergeProps(c),
        }),
      });
    } else if (cmd === 'setGlobalProperties' && a) {
      cfg.globalProperties = Object.assign({}, cfg.globalProperties, a);
    } else if (cmd === 'clear') {
      profileId = undefined;
      cfg.globalProperties = {};
    }
  }

  var prevTd = w.td && w.td.q ? w.td.q.slice() : [];
  var prevOp = w.op && w.op.q ? w.op.q.slice() : [];
  w.td = dispatch;
  if (!w.op || w.op.q) w.op = dispatch;

  var s = scriptEl();
  if (s && s.getAttribute('data-client-id')) {
    dispatch('init', {
      clientId: s.getAttribute('data-client-id'),
      apiUrl: s.getAttribute('data-api-url') || defaultEndpoint(),
      trackScreenViews: s.getAttribute('data-track-screen-views') !== 'false',
      trackOutgoingLinks: s.getAttribute('data-track-outgoing-links') === 'true',
      trackAttributes: s.getAttribute('data-track-attributes') !== 'false',
    });
  }

  prevTd.concat(prevOp).forEach(function (args) {
    dispatch.apply(null, args);
  });
})(window, document);
