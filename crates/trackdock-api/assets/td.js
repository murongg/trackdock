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
    excludePaths: [],
    redactParams: ['token', 'key', 'email'],
    globalProperties: {},
  };
  var profileId;
  var lastPath;
  var listenersBound = false;
  var booting = true;
  var pending = [];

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

  function snapshot() {
    return {
      path: w.location ? w.location.pathname : '/',
      origin: w.location ? w.location.origin : '',
      search: w.location ? w.location.search : '',
      referrer: d.referrer || '',
      timestamp: Date.now(),
    };
  }

  function excludesPath(value) {
    var path = value.split(/[?#]/, 1)[0];
    return cfg.excludePaths.some(function (pattern) {
      if (!pattern.endsWith('/*')) return path === pattern;
      var root = pattern.slice(0, -2);
      return path === root || path.indexOf(root + '/') === 0;
    });
  }

  function redactUrl(value) {
    var queryStart = value.indexOf('?');
    var hashStart = value.indexOf('#');
    if (queryStart === -1 || (hashStart !== -1 && hashStart < queryStart)) return value;
    var end = hashStart === -1 ? value.length : hashStart;
    var params = new URLSearchParams(value.slice(queryStart + 1, end));
    var names = [];
    params.forEach(function (_, name) {
      if (cfg.redactParams.indexOf(name.toLowerCase()) !== -1) names.push(name);
    });
    if (!names.length) return value;
    names.forEach(function (name) { params.delete(name); });
    var query = params.toString();
    return value.slice(0, queryStart) + (query ? '?' + query : '') + value.slice(end);
  }

  function readUtm(search) {
    var out = {};
    try {
      var p = new URLSearchParams(search);
      var map = {
        utm_source: 'utmSource',
        utm_medium: 'utmMedium',
        utm_campaign: 'utmCampaign',
        utm_term: 'utmTerm',
        utm_content: 'utmContent',
      };
      for (var k in map) {
        var v = cfg.redactParams.indexOf(k) === -1 ? p.get(k) : null;
        if (v) out[map[k]] = v;
      }
    } catch (_) {}
    return out;
  }

  function send(envelope, context) {
    try {
      if (!cfg.clientId || excludesPath(context.path)) return;
      var payload = envelope.payload;
      if (typeof payload.path === 'string') {
        if (excludesPath(payload.path)) return;
        payload.path = redactUrl(payload.path);
      }
      envelope.clientId = cfg.clientId;
      var url = (cfg.apiUrl || defaultEndpoint()).replace(/\/$/, '');
      var body = JSON.stringify(envelope);
      // Prefer fetch(keepalive: true) with text/plain to avoid both CORS preflight and browser
      // privacy filters that block Ping beacons; fall back to sendBeacon if fetch is unavailable.
      if (typeof fetch === 'function') {
        fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
          body: body,
          keepalive: true,
          credentials: 'omit',
        }).catch(function () {});
        return;
      }
      if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
        var blob = new Blob([body], { type: 'text/plain;charset=UTF-8' });
        navigator.sendBeacon(url, blob);
      }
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

  function detectClientSignals() {
    var out = [];
    try {
      if (typeof navigator !== 'undefined') {
        if (navigator.webdriver === true) out.push('webdriver');
        if (typeof navigator.userAgent === 'string' && /HeadlessChrome|PhantomJS|Playwright|Puppeteer/i.test(navigator.userAgent)) {
          out.push('headless_ua');
        }
      }
      var globals = ['__playwright__binding__', '__pw_manual', '_phantom', 'callPhantom', '__nightmare', 'domAutomation', 'domAutomationController'];
      var hasGlobal = false;
      for (var i = 0; i < globals.length; i++) {
        if (w[globals[i]]) { hasGlobal = true; break; }
      }
      if (!hasGlobal && d) {
        var keys = Object.keys(d);
        for (var j = 0; j < keys.length; j++) {
          if (keys[j].indexOf('$cdc_') === 0) { hasGlobal = true; break; }
        }
      }
      if (hasGlobal) out.push('automation_global');
      if (w.top === w && w.outerWidth === 0 && w.outerHeight === 0) out.push('zero_outer_window');
    } catch (_) {}
    return out;
  }

  function basePayload(context, extra) {
    var utm = readUtm(context.search);
    var signals = detectClientSignals();
    var p = {
      profileId: profileId,
      path: context.path,
      origin: context.origin,
      referrer: redactUrl(context.referrer),
      utmSource: utm.utmSource,
      utmMedium: utm.utmMedium,
      utmCampaign: utm.utmCampaign,
      utmTerm: utm.utmTerm,
      utmContent: utm.utmContent,
      timestamp: context.timestamp,
    };
    if (signals.length) p.clientSignals = signals;
    if (extra) {
      for (var k in extra) p[k] = extra[k];
    }
    return p;
  }

  function track(name, props, context, options) {
    if (!name) return;
    send({
      type: 'track',
      payload: basePayload(context, { name: String(name), eventId: options && options.eventId, properties: mergeProps(props) }),
    }, context);
  }

  function screenView(path, props, context) {
    var target = path || context.path;
    lastPath = target;
    send({
      type: 'track',
      payload: basePayload(context, { name: 'screen_view', path: target, properties: mergeProps(props) }),
    }, context);
  }

  function identify(idOrTraits, traits, context) {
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
        timestamp: context.timestamp,
        properties: mergeProps(t.properties),
      },
    }, context);
  }

  function bindAutoListeners() {
    if (listenersBound) return;
    listenersBound = true;

    if (cfg.trackScreenViews) {
      var check = function () {
        try {
          var context = snapshot();
          if (context.path !== lastPath) screenView(context.path, undefined, context);
        } catch (_) {}
      };
      check();
      ['pushState', 'replaceState'].forEach(function (method) {
        try {
          if (!w.history || !w.history[method]) return;
          var original = w.history[method].bind(w.history);
          w.history[method] = function () {
            original.apply(null, arguments);
            check();
          };
        } catch (_) {}
      });
      w.addEventListener('popstate', check);
    }

    if (cfg.trackOutgoingLinks || cfg.trackAttributes) {
      d.addEventListener(
        'click',
        function (ev) {
          var target = ev.target;
          if (!target || !target.closest) return;
          var context = snapshot();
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
                track(evName, attrs, context);
              }
            }
          }
          if (cfg.trackOutgoingLinks) {
            var anchor = target.closest('a[href]');
            if (anchor && anchor.getAttribute('href')) {
              try {
                var u = new URL(anchor.getAttribute('href'), w.location.href);
                if (u.origin !== w.location.origin && (u.protocol === 'http:' || u.protocol === 'https:')) {
                  track('link_out', { href: redactUrl(u.href), host: u.host }, context);
                }
              } catch (_) {}
            }
          }
        },
        true
      );
    }
  }

  function strings(value) {
    return Array.isArray(value) ? value.filter(function (item) { return typeof item === 'string'; }) : [];
  }

  function listAttribute(script, name) {
    try { return JSON.parse(script.getAttribute(name)); } catch (_) { return []; }
  }

  function run(args) {
    var cmd = args[0], a = args[1], b = args[2], c = args[3];
    var context = args.context || snapshot();
    if (!cfg.clientId && cmd !== 'init') {
      pending.push(Object.assign(Array.prototype.slice.call(args), { context: context }));
      return;
    }
    if (cmd === 'init' && a && typeof a === 'object') {
      if (a.clientId) cfg.clientId = String(a.clientId);
      if (a.apiUrl) cfg.apiUrl = String(a.apiUrl);
      if (typeof a.trackScreenViews === 'boolean') cfg.trackScreenViews = a.trackScreenViews;
      if (typeof a.trackOutgoingLinks === 'boolean') cfg.trackOutgoingLinks = a.trackOutgoingLinks;
      if (typeof a.trackAttributes === 'boolean') cfg.trackAttributes = a.trackAttributes;
      if (a.excludePaths) cfg.excludePaths = strings(a.excludePaths);
      if (a.redactParams) cfg.redactParams = ['token', 'key', 'email'].concat(strings(a.redactParams).map(function (name) { return name.toLowerCase(); }));
      if (a.globalProperties) cfg.globalProperties = Object.assign({}, cfg.globalProperties, a.globalProperties);
      if (cfg.clientId) {
        pending.splice(0).forEach(run);
        if (!booting) bindAutoListeners();
      }
    } else if (cmd === 'track') {
      track(a, b, context, c);
    } else if (cmd === 'screenView') {
      screenView(a, b, context);
    } else if (cmd === 'identify') {
      identify(a, b, context);
    } else if (cmd === 'alias') {
      if (a) {
        profileId = String(a);
        send({ type: 'alias', payload: { profileId: profileId, deviceId: b, timestamp: context.timestamp } }, context);
      }
    } else if (cmd === 'increment' || cmd === 'decrement') {
      if (a) {
        send({
          type: cmd,
          payload: { profileId: profileId, property: String(a), value: typeof b === 'number' ? b : 1, timestamp: context.timestamp },
        }, context);
      }
    } else if (cmd === 'revenue') {
      send({
        type: 'revenue',
        payload: basePayload(context, {
          name: '$revenue',
          eventId: args[4] && args[4].eventId,
          revenue: Number(a) || 0,
          currency: (b || 'USD').toUpperCase(),
          properties: mergeProps(c),
        }),
      }, context);
    } else if (cmd === 'setGlobalProperties' && a) {
      cfg.globalProperties = Object.assign({}, cfg.globalProperties, a);
    } else if (cmd === 'clear') {
      profileId = undefined;
      cfg.globalProperties = {};
    }
  }

  var prevTd = w.td && w.td.q ? w.td.q.slice() : [];
  w.td = function () {
    try {
      run(arguments);
    } catch (_) {}
  };

  var s = scriptEl();
  if (s && s.getAttribute('data-client-id')) {
    run(['init', {
      clientId: s.getAttribute('data-client-id'),
      apiUrl: s.getAttribute('data-api-url') || defaultEndpoint(),
      trackScreenViews: s.getAttribute('data-track-screen-views') !== 'false',
      trackOutgoingLinks: s.getAttribute('data-track-outgoing-links') === 'true',
      trackAttributes: s.getAttribute('data-track-attributes') !== 'false',
      excludePaths: listAttribute(s, 'data-exclude-paths'),
      redactParams: listAttribute(s, 'data-redact-params'),
    }]);
  } else {
    // Client helpers may queue events before the inline configuration runs.
    var initIndex = prevTd.findIndex(function (args) { return args[0] === 'init'; });
    if (initIndex !== -1) run(prevTd.splice(initIndex, 1)[0]);
  }

  prevTd.forEach(run);
  booting = false;
  if (cfg.clientId) bindAutoListeners();
})(window, document);
