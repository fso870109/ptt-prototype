(function () {
  var KEY = 'ptt_theme';
  function preferDark() {
    try { return window.matchMedia('(prefers-color-scheme: dark)').matches; } catch (e) { return true; }
  }
  function apply(mode) {
    var m = mode || localStorage.getItem(KEY) || 'system';
    document.documentElement.dataset.theme = m;
    var dark = m === 'dark' || (m !== 'light' && preferDark());
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.content = dark ? '#0f172a' : '#f8fafc';
  }
  window.PttTheme = {
    get: function () { return localStorage.getItem(KEY) || 'system'; },
    set: function (mode) { localStorage.setItem(KEY, mode); apply(mode); },
    apply: apply
  };
  apply();
  // 大字模式：整頁放大，給視力不好或在戶外、市場裡使用的人
  try { if (localStorage.getItem('ptt_big') === '1') document.documentElement.classList.add('big'); } catch (e) {}
  window.PttBig = {
    get: function () { return localStorage.getItem('ptt_big') === '1'; },
    set: function (on) { localStorage.setItem('ptt_big', on ? '1' : '0'); document.documentElement.classList.toggle('big', !!on); }
  };
  try {
    window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', function () { apply(); });
  } catch (e) {}
})();
