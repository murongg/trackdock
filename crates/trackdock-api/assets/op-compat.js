function (loadTracker) {
  var legacy = window.op;
  var tracker = window.td;
  if (!window.__tdLoaded && legacy !== tracker && legacy && legacy.q) {
    window.td = { q: (tracker && tracker.q ? tracker.q : []).concat(legacy.q) };
  }
  loadTracker();
  if (!legacy || legacy.q) window.op = window.td;
}
