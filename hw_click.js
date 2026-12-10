// ===== 硬件键鼠点击桥接 =====
// 目的：用真实 USB HID 设备点击，使 event.isTrusted === true，规避 BOSS risk-detection 的 99004。
//
// 工作方式：
//   content script 算出目标元素在【屏幕物理像素】中的坐标
//     → 通过 chrome.runtime.sendMessage 发给 background
//     → background 调用本机 vitmouse 桥接服务
//     → 硬件盒子发出真实鼠标事件
//
// 桥接服务（独立的 HTTP 服务，与 vitmouse MCP 共用底层 msdk.dll）：
//   POST http://127.0.0.1:18732/click
//   body: { "x": 123, "y": 456, "button": "left", "smooth": true }
//   返回: { "ok": true }
//
// 未安装桥接服务时自动降级为 element.click()（保持功能可用，但会触发 99004）。

var HW_BRIDGE_URL = 'http://127.0.0.1:18732';
// ★ 仅内部版启用硬件桥接：商店版不本地监听端口，避免审核时被质疑「要求本地服务」
var _HW_ENABLED = ('$$IS_PAID$$' !== 'true');
var _hwAvailable = null;      // null=未知, true/false=已探测
var _hwFailCount = 0;         // 连续失败次数，超过阈值后本次会话不再尝试
var _HW_MAX_FAILS = 3;

// 探测桥接服务是否可用（结果缓存，失败超过阈值后不再探测）
async function hwProbe() {
  if (!_HW_ENABLED) return false;
  if (_hwAvailable !== null) return _hwAvailable;
  if (_hwFailCount >= _HW_MAX_FAILS) return false;
  try {
    var ctrl = new AbortController();
    var t = setTimeout(function(){ ctrl.abort(); }, 800);
    var resp = await fetch(HW_BRIDGE_URL + '/ping', { signal: ctrl.signal });
    clearTimeout(t);
    _hwAvailable = resp.ok;
  } catch (e) {
    _hwAvailable = false;
    _hwFailCount++;
  }
  return !!_hwAvailable;
}

// 计算元素中心点【相对于视口】的坐标（CSS 像素）
// 屏幕坐标由服务端用 Windows API 精确换算（ClientToScreen），
// 避免浏览器自报的 outerHeight/innerHeight 在多显示器/任务栏场景下失真。
function _elementViewportPoint(el) {
  try {
    var rect = el.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) return null;

    var x = rect.left + rect.width / 2;
    var y = rect.top + rect.height / 2;

    // 元素在 iframe 内：累加各级 iframe 的视口内偏移
    var win = el.ownerDocument.defaultView || window;
    for (var depth = 0; depth < 6; depth++) {
      var fe = null;
      try { fe = win.frameElement; } catch (e) { break; }
      if (!fe) break;
      var fr = fe.getBoundingClientRect();
      x += fr.left;
      y += fr.top;
      win = fe.ownerDocument.defaultView;
    }

    return {
      relX: x,
      relY: y,
      dpr: window.devicePixelRatio || 1,
      vw: window.innerWidth,
      vh: window.innerHeight,
      title: ((document.title || '').replace(/\s*-\s*Google Chrome.*$/i, '') || '').slice(0, 30)
    };
  } catch (e) {
    return null;
  }
}

// 通过硬件桥接点击；失败返回 false（调用方自行降级）
async function hwClick(el, opts) {
  opts = opts || {};
  if (!el) return false;
  if (!(await hwProbe())) return false;

  var pt = _elementViewportPoint(el);
  if (!pt) return false;

  try {
    var ctrl = new AbortController();
    var t = setTimeout(function(){ ctrl.abort(); }, 3000);
    var resp = await fetch(HW_BRIDGE_URL + '/click', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        relX: pt.relX, relY: pt.relY,
        dpr: pt.dpr, vw: pt.vw, vh: pt.vh,
        title: pt.title,
        button: opts.button || 'left',
        smooth: opts.smooth !== false,
        returnBefore: opts.returnBefore !== false  // 点完是否把鼠标移回原位
      }),
      signal: ctrl.signal
    });
    clearTimeout(t);
    if (!resp.ok) { _hwFailCount++; return false; }
    _hwFailCount = 0;
    return true;
  } catch (e) {
    _hwFailCount++;
    if (_hwFailCount >= _HW_MAX_FAILS) _hwAvailable = false;
    return false;
  }
}

// ★ 统一点击入口：优先硬件，失败降级 JS click
// 返回 { via: 'hardware' | 'js' }
async function smartClick(el, opts) {
  opts = opts || {};
  if (!el) return { via: 'none' };
  try {
    if (el.offsetParent === null && el.getClientRects().length === 0) return { via: 'none' };
  } catch (e) {}

  if (await hwClick(el, opts)) {
    // 硬件点击已由系统派发，稍等让页面响应
    await humanDelay(60, 160);
    return { via: 'hardware' };
  }

  // 降级：JS 原有点击（保留 javascript: 链接的 CSP 规避逻辑）
  var href = el.getAttribute && el.getAttribute('href');
  if (href && href.indexOf('javascript:') === 0) {
    el.removeAttribute('href');
    el.click();
    el.setAttribute('href', href);
  } else if (typeof el.click === 'function') {
    el.click();
  }
  return { via: 'js' };
}
