/* ShopBot 原型共享脚本：页面外壳、导航、原型说明抽屉、证据绑定。纯前端，无网络请求。 */
(function () {
  "use strict";

  var PAGES = [
    ["C01", "首页", "4:2"], ["C02", "订单查询与取消", "4:274"], ["C03", "退货退款", "4:459"],
    ["C04", "物流查询", "4:667"], ["C05", "转人工客服", "4:880"], ["C06", "投诉处理", "4:1070"],
    ["C07", "地址修改（Phase 4 演示）", "4:1428"], ["C08", "发票开具", "4:1633"], ["C09", "价保服务", "4:1870"],
    ["C10", "售后进度追踪", "4:2072"], ["C11", "服务评价", "4:2287"], ["C12", "异常状态", "4:2399"],
    ["A01", "监控仪表盘", "1:4167"], ["A02", "意图分析", "1:4482"], ["A03", "质量评测", "1:4918"],
    ["A04", "安全护栏配置", "1:5272"], ["A05", "会话审计", "1:5684"], ["A06", "人工工作台", "1:6201"],
    ["A07", "灰度发布管理", "1:6529"], ["A08", "用户反馈分析", "1:6945"], ["A09", "知识库管理", "1:7335"],
    ["A10", "工具调用监控", "1:7777"], ["A11", "质量抽检", "1:8619"], ["A12", "告警规则配置", "1:9064"]
  ];
  // 侧栏顺序与文案取自 Figma A06（1:6201）的“统一导航”
  var NAV = [
    ["A01", "监控仪表盘", "dashboard"], ["A02", "意图分析", "intent"], ["A10", "工具监控", "tools"],
    ["A12", "告警配置", "alerts"], ["A03", "质量评测", "quality"], ["A11", "质量抽检", "qa"],
    ["A08", "用户反馈", "feedback"], ["A05", "会话审计", "audit"], ["A06", "人工工作台", "workbench"],
    ["A09", "知识库", "knowledge"], ["A04", "安全护栏", "guardrails"], ["A07", "灰度发布", "rollout"]
  ];
  /* ---------- 对外链接（回填清单：唯一需要改的地方） ----------
     repo：公开 GitHub 仓库根地址，ticket 13 建库后回填，例 "https://github.com/<owner>/<repo>"
     demo：公网 Demo，ticket 07 上线后回填，例 "https://demo.velox26.eu.cc"
     为 null 时顶栏对应项显示为“即将公开 / 即将上线”，不可点。 */
  var LINKS = { repo: "https://github.com/yshihao636/shopbot-portfolio", demo: null };
  var LOCAL = location.protocol === "file:";
  var IN_PAGES = /\/pages\/[^/]*$/.test(location.pathname);
  var UP = IN_PAGES ? "../" : "";
  // 仓库内文件的地址：本地打开用相对路径；线上有仓库地址时指向 GitHub 渲染页；否则返回 null
  function repoUrl(path) {
    if (LOCAL) return UP + "../../" + path;
    return LINKS.repo ? LINKS.repo + "/blob/main/" + path : null;
  }
  function topbar() {
    function item(label, url, pendingText, on) {
      if (!url) return '<span class="tb-item off" title="' + esc(pendingText) + '">' + label + "<small>" + esc(pendingText) + "</small></span>";
      return '<a class="tb-item' + (on ? " on" : "") + '" href="' + url + '"' + (on ? ' aria-current="page"' : "") + ">" + label + "</a>";
    }
    var readme = LOCAL ? UP + "../../README.md" : LINKS.repo ? LINKS.repo + "#readme" : null;
    return h('<nav class="topbar" aria-label="作品集导航"><span class="tb-brand">ShopBot 作品集</span>' +
      item("结论", readme, "仓库公开后可看") +
      item("原型", UP + "index.html", "", true) +
      item("Demo", LINKS.demo, "即将上线") +
      item("仓库", LINKS.repo, "即将公开") + "</nav>");
  }
  // 把仓库内相对链接（案例页、README）改成当前环境可用的地址；不可用时变成不可点的文字
  function fixRepoLinks(root) {
    $$('a[href*="cases/"], a[href$="README.md"]', root).forEach(function (a) {
      if (a.closest(".topbar")) return;
      var m = a.getAttribute("href").match(/(portfolio\/)?cases\/([\w.-]+\.md)$/);
      var url = m ? repoUrl("portfolio/cases/" + m[2]) : null;
      if (url) { a.setAttribute("href", url); return; }
      if (!LOCAL) { var s = document.createElement("span"); s.className = "link-off"; s.title = "仓库公开后可点"; s.textContent = a.textContent; a.replaceWith(s); }
    });
  }

  var IDN = {
    mock: "mock-v1 业务事实", eval: "离线评测证据", none: "未接入 / 暂无真实数据",
    sim: "模拟：按状态契约推演", pending: "未重测 / 不显示数值"
  };

  function $(s, r) { return (r || document).querySelector(s); }
  function $$(s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); }
  function h(html) { var d = document.createElement("div"); d.innerHTML = html.trim(); return d.firstChild; }
  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"]/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]; }); }
  function file(id) { return id.toLowerCase() + ".html"; }
  function page() { return window.PAGE || {}; }

  function toast(msg) {
    var t = h('<div class="toast" role="status">' + esc(msg) + "</div>");
    document.body.appendChild(t);
    setTimeout(function () { t.remove(); }, 2200);
  }

  function idn(kind, text) {
    return '<span class="idn ' + kind + '" title="' + esc(IDN[kind]) + '">' + esc(text || IDN[kind]) + "</span>";
  }
  function na(text) { return '<span class="na">' + esc(text || "未接入 / 暂无真实数据") + "</span>"; }

  /* ---------- 证据 ---------- */
  var EVIDENCE = (window.SHOPBOT_EVIDENCE && window.SHOPBOT_EVIDENCE.records) || [];
  var EVMAP = {};
  EVIDENCE.forEach(function (r) { EVMAP[r.id] = r; });
  function ev(id) { return EVMAP[id]; }
  function fmtEv(r, fmt) {
    if (!r) return "证据缺失";
    if (r.identity === "pending" || r.value === null) return r.stage;
    var v = r.value + (r.unit === "%" ? "%" : "");
    if (fmt === "frac") return r.numerator + "/" + r.denominator;
    if (fmt === "both" && r.unit === "次" && r.denominator != null) return r.value + " 次 / " + r.denominator + " " + (r.den_unit || "次运行");
    if (fmt === "both" && r.denominator != null) return r.numerator + "/" + r.denominator + "（" + v + "）";
    if (fmt === "count") return String(r.value);
    if (fmt === "den") return r.denominator == null ? "—" : String(r.denominator);
    return r.unit && r.unit !== "%" ? r.value + " " + r.unit : v;
  }
  function idnLabel(r) {
    if (!r) return "";
    if (r.identity === "pending") return idn("pending", r.stage);
    if (r.display === "hidden") return idn("pending", r.stage + " · 不显示数值");
    return idn("eval", r.batch + " · 硬性检查");
  }
  function bindEvidence(root) {
    $$("[data-ev]", root).forEach(function (el) {
      if (el.hasAttribute("data-bound")) return;
      el.setAttribute("data-bound", "");
      var r = ev(el.getAttribute("data-ev"));
      el.classList.add("ev");
      if (r && (r.identity === "pending" || r.display === "hidden")) el.classList.add("pending");
      el.textContent = fmtEv(r, el.getAttribute("data-fmt"));
      el.title = r ? r.label + "｜来源 " + r.source + " → " + r.anchor + "（点击查看）" : "";
      el.tabIndex = 0;
      el.addEventListener("click", function () { openDrawer(r); });
      if (el.hasAttribute("data-idn") && r) el.insertAdjacentHTML("afterend", " " + idnLabel(r));
    });
  }
  function evDetail(r) {
    if (!r) return "";
    function row(k, v) { return v == null || v === "" ? "" : "<dt>" + k + "</dt><dd>" + esc(v) + "</dd>"; }
    return '<dl class="evbox">' + row("指标", r.label) + row("ID", r.id) +
      row("值", r.value === null ? (r.display === "hidden" ? "（不显示：" + r.stage + "）" : "（空，待产出）") : r.value + " " + (r.unit || "")) +
      row("分子/分母", r.numerator != null ? r.numerator + " / " + r.denominator : null) +
      row("统计范围", r.scope) + row("身份", r.identity) + row("实验", r.batch) + row("批次", r.batches ? r.batches.join("、") : null) + row("出处", r.source) +
      row("锚点", r.anchor) + row("计算式", r.formula) + row("舍入", r.rounding) + row("阶段", r.stage) +
      row("限制", r.note) + "</dl>";
  }

  /* ---------- 抽屉 ---------- */
  function openDrawer(evRec) {
    closeDrawer();
    var p = page(), cur = p.id;
    var links = PAGES.map(function (x) {
      return '<a href="' + file(x[0]) + '" class="' + (x[0] === cur ? "on" : "") + '">' + x[0] + " " + x[1] + "</a>";
    }).join("");
    var n = p.notes || {};
    function list(arr) { return arr && arr.length ? "<ul>" + arr.map(function (s) { return "<li>" + s + "</li>"; }).join("") + "</ul>" : "<p class='muted'>无</p>"; }
    var meta = PAGES.filter(function (x) { return x[0] === cur; })[0];
    var html = '<div class="drawer-mask" data-close></div><aside class="drawer" role="dialog" aria-label="原型说明">' +
      '<button class="close" data-close aria-label="关闭">×</button>' +
      "<h2>原型说明" + (cur ? " · " + cur : "") + "</h2>" +
      '<p class="muted small">ShopBot 一期可点击原型。纯前端状态，无后端、无模型调用；刷新页面即重置。</p>' +
      (evRec ? "<h3>证据详情</h3>" + evDetail(evRec) : "") +
      (meta ? "<h3>设计来源</h3><p class='small'>Figma 文件 jcbVWOwSXaP5VnJBAFA3Vv，节点 " + meta[2] + "（读取于 2026-11-09）。</p>" : "") +
      (n.basis ? "<h3>设计依据</h3>" + list(n.basis) : "") +
      (n.diffs ? "<h3>与 Figma 的差异</h3>" + list(n.diffs) : "") +
      "<h3>数据身份</h3><div class='legend small'>" +
      "<div>" + idn("mock", "mock-v1") + " 业务示例事实，来自冻结 mock-v1，身份数据为合成</div>" +
      "<div>" + idn("eval", "离线评测") + " 最新一轮离线评测（实验 10–12）的硬性检查结果，与案例页一致；点数字可看批次与出处</div>" +
      "<div>" + idn("none", "未接入") + " 无线上数据的运营指标，不填数字</div>" +
      "<div>" + idn("sim", "模拟") + " 前端按状态契约推演的交互状态，不是评测事实</div>" +
      "<div>" + idn("pending", "未重测") + " 最新一轮没有重新测量或不进结论的指标，只保留定义，不显示数值</div></div>" +
      "<h3>全部页面</h3><div class='pg'>" + links + "</div>" +
      "<p class='mt16'><a class='proto-btn' href='../index.html'>返回原型目录</a></p></aside>";
    var wrap = document.createElement("div");
    wrap.id = "drawer";
    wrap.innerHTML = html;
    document.body.appendChild(wrap);
    $$("[data-close]", wrap).forEach(function (b) { b.addEventListener("click", closeDrawer); });
    var c = $(".close", wrap); if (c) c.focus();
  }
  function closeDrawer() { var d = $("#drawer"); if (d) d.remove(); }
  document.addEventListener("keydown", function (e) { if (e.key === "Escape") closeDrawer(); });

  /* ---------- 外壳 ---------- */
  function clientShell() {
    var phone = $(".phone");
    if (!phone) return;
    var p = page();
    var back = p.back || (p.id === "C01" ? "../index.html" : "c01.html");
    var head = h('<header class="c-head">' +
      '<a class="ic" href="' + back + '" aria-label="返回"><img src="../assets/icons/c-back.svg" alt=""></a>' +
      '<div class="row grow" style="padding-left:8px"><span class="c-avatar"><img src="../assets/icons/c-bot-header.svg" alt=""></span>' +
      '<div><div class="c-title">' + esc(p.headTitle || "ShopBot 智能客服") + '</div><div class="c-status"><span class="dot"></span>' + esc(p.headStatus || "在线") + "</div></div></div>" +
      '<button class="ic" data-proto aria-label="原型说明与页面导航"><img src="../assets/icons/c-more.svg" alt=""></button></header>');
    phone.insertBefore(head, phone.firstChild);
    if (!p.noInput) {
      phone.appendChild(h('<div class="c-input"><div class="box">' + esc(p.inputHint || "输入消息...") + '</div>' +
        '<button class="send" aria-label="发送" data-send><img src="../assets/icons/c-send.svg" alt=""></button></div>'));
    }
  }
  function adminShell() {
    var body = $(".a-body");
    if (!body) return;
    var p = page();
    var nav = NAV.map(function (n) {
      var on = n[0] === p.id;
      return '<a href="' + file(n[0]) + '" class="' + (on ? "on" : "") + '"' + (on ? ' aria-current="page"' : "") + '><img src="../assets/icons/nav-' + n[2] + (on ? "-active" : "") + '.svg" alt="">' + n[1] + "</a>";
    }).join("");
    var wrap = h('<div class="a-wrap"><aside class="a-side"><a class="a-logo" href="a01.html"><img src="../assets/icons/logo.svg" alt="">ShopBot Admin</a>' +
      '<nav class="a-nav" aria-label="管理端导航">' + nav + "</nav>" +
      '<div class="a-foot"><span class="av">YZ</span><div><b>运维管理员</b><span>admin@shopbot.ai</span></div></div></aside>' +
      '<div class="a-main"><header class="a-head"><a class="crumb" href="a01.html">首页</a><img src="../assets/icons/breadcrumb-sep.svg" alt="" width="16" height="16"><span class="crumb"><b>' + esc(p.crumb || p.title) + "</b></span>" +
      '<div class="right">' + (p.headRight || "") + '<button class="proto-btn" data-proto>原型说明 · 页面导航</button></div></header></div></div>');
    body.parentNode.insertBefore(wrap, body);
    $(".a-main", wrap).appendChild(body);
  }

  /* ---------- 通用交互 ---------- */
  function wire(root) {
    $$("[data-proto]", root).forEach(function (b) { b.addEventListener("click", function () { openDrawer(); }); });
    // 选项卡：容器 [data-tabs]，按钮 [data-tab=key]，面板 [data-pane=key]（同一 data-tabs 组名）
    $$("[data-tabs]", root).forEach(function (g) {
      var name = g.getAttribute("data-tabs");
      $$("[data-tab]", g).forEach(function (b) {
        b.addEventListener("click", function () {
          $$("[data-tab]", g).forEach(function (x) { x.classList.toggle("on", x === b); x.setAttribute("aria-selected", x === b); });
          $$('[data-pane-of="' + name + '"]').forEach(function (p) { p.classList.toggle("hidden", p.getAttribute("data-pane") !== b.getAttribute("data-tab")); });
          g.dispatchEvent(new CustomEvent("tabchange", { detail: b.getAttribute("data-tab") }));
        });
      });
    });
    $$("[data-toggle]", root).forEach(function (b) {
      b.addEventListener("click", function () {
        var t = document.getElementById(b.getAttribute("data-toggle"));
        if (!t) return;
        t.classList.toggle("hidden");
        b.setAttribute("aria-expanded", !t.classList.contains("hidden"));
      });
    });
    $$("[data-send]", root).forEach(function (b) { b.addEventListener("click", function () { toast("原型不接入模型：请使用页面内的按钮操作"); }); });
  }

  /* ---------- 聊天辅助 ---------- */
  var BOT = '<div class="av"><img src="../assets/icons/c-bot.svg" alt=""></div>';
  function user(text, time) { return '<div class="msg user"><div class="stack"><div class="bubble">' + esc(text) + '</div><div class="time">' + (time || "") + "</div></div></div>"; }
  function bot(inner, time, av) { return '<div class="msg">' + (av ? '<div class="av human">' + av + "</div>" : BOT) + '<div class="stack"><div class="bubble">' + inner + '</div><div class="time">' + (time || "") + "</div></div></div>"; }
  function add(container, html) {
    container.insertAdjacentHTML("beforeend", html);
    var last = container.lastElementChild;
    wire(last); bindEvidence(last); fixRepoLinks(last);
    if (last.scrollIntoView) last.scrollIntoView({ block: "nearest" });
    return last;
  }
  function sys(text) { return '<div class="sys"><img src="../assets/icons/c-info.svg" alt=""><span>' + text + "</span></div>"; }
  function stamp(state) {
    var m = { "待确认": "pending", "待审核": "review", "已取消": "cancel", "已作废": "cancel", "已提交": "ok", "已完成": "ok", "阻断": "bad", "转专岗": "review" };
    return '<span class="stamp ' + (m[state] || "pending") + '">' + esc(state) + "</span>";
  }
  function money(n) { return "¥" + Number(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }

  window.SB = { $: $, $$: $$, h: h, esc: esc, toast: toast, idn: idn, na: na, ev: ev, fmtEv: fmtEv, idnLabel: idnLabel,
    bindEvidence: bindEvidence, openDrawer: openDrawer, PAGES: PAGES, wire: wire, LINKS: LINKS, fixRepoLinks: fixRepoLinks,
    user: user, bot: bot, add: add, sys: sys, stamp: stamp, money: money };

  document.addEventListener("DOMContentLoaded", function () {
    clientShell();
    adminShell();
    document.body.insertBefore(topbar(), document.body.firstChild);
    fixRepoLinks(document);
    if (page().id) document.title = page().id + " " + (page().title || "") + " · ShopBot 原型";
    wire(document);
    bindEvidence(document);
    if (typeof window.PAGE_INIT === "function") window.PAGE_INIT();
  });
})();
