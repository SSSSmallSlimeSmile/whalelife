/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { api, escapeHTML as e } from "./api.js";
import { icon } from "./icons.js";

const endpoint = "/api/console/access";
const panelSelector = "[data-console-access]";

export function togglePassword(input, button, name) {
  const show = input.type === "password";
  input.type = show ? "text" : "password";
  button.setAttribute("aria-label", (show ? "隐藏" : "显示") + name);
  button.setAttribute("aria-pressed", String(show));
  button.innerHTML = icon(show ? "eyeOff" : "eye");
}

function preferredAddress(data) {
  if (data.address) return data.interfaces.some(item => item.address === data.address) ? data.address : "";
  // Only familiar physical adapter names qualify for one-click setup. A VPN or
  // virtual switch can also have a private IPv4 address; keep those a manual choice.
  const physical = /^(?:(?:wi-fi|wifi|wlan|ethernet|无线局域网|无线网络连接|以太网|本地连接)(?:\s+\d+)?|(?:eth|en|wlan)\d+|(?:en|wl)(?:p\d+s\d+(?:f\d+)?|o\d+|s\d+(?:f\d+)?|x[\da-f]{12}))$/i;
  const home = /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/;
  const candidates = data.interfaces.filter(({ name, address }) => physical.test(name) && home.test(address));
  return candidates.length === 1 ? candidates[0].address : "";
}

function lanRow(ui, waiting) {
  const data = ui.data;
  const online = data.lanUrls.length > 0;
  const needsConnection = data.lanEnabled && !online;
  const retry = needsConnection && data.address && data.interfaces.some(item => item.address === data.address);
  const noDirectAddress = needsConnection && !data.address;
  const switching = ui.saving?.lanEnabled;
  let description = data.hasPassword ? "开启后，同一网络的设备可用密码访问。" : "开启后，同一网络的设备可免密码访问。";
  if (switching !== undefined) description = switching ? "正在连接局域网…" : "正在关闭局域网访问…";
  else if (online) description = data.lanUrls.map(url => `<a href="${e(url)}">${e(url)}</a>`).join(" ");
  else if (noDirectAddress) description = "尚未开启直连。";
  else if (needsConnection) description = "尚无可用的局域网地址。";
  const editor = ui.networkEditor ? `<div class="pref-detail pref-editor" id="console-network-editor">
    <label for="console-lan-address">${data.lanEnabled ? "选择连接网络" : "选择网络后开启"}</label>
    <div class="pref-inline-actions"><select id="console-lan-address"${waiting}>
      <option value="">${data.interfaces.length ? "请选择 Wi-Fi 或有线网络" : "请先连接 Wi-Fi 或有线网络"}</option>
      ${data.interfaces.map(({ name, address }) => `<option value="${e(address)}"${online && data.address === address ? " selected" : ""}>${e(name)} · ${e(address)}</option>`).join("")}
    </select><button type="button" class="btn small" data-network-cancel${waiting}>取消</button></div></div>` : "";
  return `<div class="pref-row" aria-busy="${switching !== undefined}">
    <div class="pref-info"><label class="pref-title" for="console-lan-enabled">局域网访问</label>
      <div class="pref-description pref-links" id="console-lan-help">${description}
      ${!editor && (online || retry) ? `<button type="button" class="btn link small" data-network-edit aria-expanded="false"${waiting}>切换网络</button>` : ""}</div></div>
    <div class="pref-action">${!editor && needsConnection ? `<button type="button" class="btn small" data-lan-connect${waiting}>${retry ? "重试连接" : "启用直连"}</button>` : ""}
      <input id="console-lan-enabled" class="pref-toggle" type="checkbox" role="switch" aria-describedby="console-lan-help"${(switching ?? data.lanEnabled) ? " checked" : ""}${waiting}></div>
    ${data.warning && (!noDirectAddress || ui.networkEditor) ? `<small class="pref-detail access-warning" role="status">${e(data.warning)}</small>` : ""}
    ${editor}</div>`;
}

function passwordRow(ui, waiting) {
  const has = ui.data.hasPassword;
  return `<div class="pref-row">
    <div class="pref-info"><div class="pref-title">访问密码</div><div class="pref-description">${has ? "已设置，本机和局域网共用。" : "未设置，打开控制台即可进入。"}</div></div>
    <div class="pref-action"><button type="button" class="btn small" id="console-password-edit" data-password-edit aria-expanded="${!!ui.passwordEditor}"${waiting}>${has ? "修改密码" : "设置密码"}</button></div>
    ${ui.passwordEditor ? `<form class="pref-detail pref-editor" data-access-password-form>
      <label for="console-new-password">${has ? "新密码" : "访问密码"}</label>
      <div class="secret-input"><input type="password" id="console-new-password" autocomplete="new-password"${waiting}>
        <button type="button" class="icon-btn" data-access-eye aria-label="显示访问密码" aria-pressed="false"${waiting}>${icon("eye")}</button></div>
      <div class="pref-inline-actions"><button type="submit" class="btn primary small" data-password-save${!ui.password || ui.saving ? " disabled" : ""}>保存密码</button>
        <button type="button" class="btn small" data-password-cancel${waiting}>取消</button>
        ${has ? `<button type="button" class="btn link small" data-password-remove${waiting}>移除密码</button>` : ""}</div>
    </form>` : ""}</div>`;
}

export function consoleAccessContent(app) {
  const ui = app.consoleAccess;
  const data = ui?.data;
  if (!data) return ui?.error
    ? `<p class="form-error" role="alert">${e(ui.error)}</p><button type="button" class="btn small" data-access-reload>重新读取访问设置</button>`
    : '<p class="muted" role="status">正在读取控制台访问设置…</p>';
  const waiting = ui.saving ? " disabled" : "";
  return lanRow(ui, waiting) + passwordRow(ui, waiting) +
    (ui.error ? `<p class="form-error" role="alert">${e(ui.error)}</p>` : "");
}

function redraw(app, ui, nextFocus) {
  if (app.consoleAccess !== ui) return;
  const panel = app.content.querySelector(panelSelector);
  if (!panel) return;
  const focused = globalThis.document?.activeElement;
  const focusId = focused?.id && panel.contains(focused) ? focused.id : "";
  panel.innerHTML = consoleAccessContent(app);
  bindControls(app, ui, panel);
  const selector = nextFocus || (focusId && "#" + focusId);
  if (selector) panel.querySelector(selector)?.focus?.({ preventScroll: true });
}

export function setStartupControlsBusy(app) {
  const controls = app.content.querySelector("[data-startup-controls]");
  if (controls) controls.disabled = app.pendingOpenBrowser !== undefined || Boolean(app.consoleAccess?.saving);
}

export function refreshConsoleAccess(app) {
  const ui = app.consoleAccess;
  if (!ui) return;
  delete ui.reading;
  return read(app, ui);
}

async function read(app, ui) {
  if (ui.reading || ui.saving) return;
  const token = ui.reading = {};
  try {
    const data = await api(endpoint);
    if (app.consoleAccess !== ui || ui.reading !== token) return;
    // Refresh the interfaces even while editing, but submit against the original revision.
    if (ui.networkEditor || ui.password) data.revision = ui.data.revision;
    if (!ui.error && JSON.stringify(ui.data) === JSON.stringify(data)) return;
    ui.error = "";
    ui.data = data;
  } catch (error) {
    if (app.consoleAccess !== ui || ui.reading !== token) return;
    if (error.status === 401) return app.requireLogin();
    ui.error = error.message;
  } finally {
    if (ui.reading === token) delete ui.reading;
  }
  redraw(app, ui);
}

async function save(app, ui, patch) {
  if (ui.saving || app.pendingOpenBrowser !== undefined || app.consoleAccess !== ui) return;
  ui.saving = patch;
  setStartupControlsBusy(app);
  delete ui.reading;
  ui.error = "";
  redraw(app, ui);
  try {
    const revision = ui.data.revision;
    const { passwordChanged, ...data } = await api(endpoint, { revision, ...patch });
    if (app.consoleAccess !== ui) return;
    ui.data = data;
    if (app.state?.config?.revision === revision) app.state.config.revision = data.revision;
    if (Object.hasOwn(patch, "password")) {
      ui.password = "";
      ui.passwordEditor = false;
      if (passwordChanged) {
        app.requireLogin(data.hasPassword ? "密码已保存，请输入新密码进入控制台。" : "密码已移除，请直接进入控制台。");
        return;
      }
      app.toast("密码设置已保存");
    } else {
      ui.networkEditor = false;
      app.toast(data.warning || "局域网设置已生效", Boolean(data.warning));
    }
  } catch (error) {
    if (app.consoleAccess !== ui) return;
    if (error.status === 401) return app.requireLogin();
    ui.error = error.message;
    if (error.status === 409) {
      try {
        ui.data = await api(endpoint);
        ui.error += "。已读取最新设置，请核对后再保存。";
      } catch (refreshError) {
        if (refreshError.status === 401) return app.requireLogin();
        ui.error += "。重新读取失败：" + refreshError.message;
      }
    }
  } finally {
    ui.saving = false;
    setStartupControlsBusy(app);
    redraw(app, ui);
  }
}

function bindControls(app, ui, panel) {
  const field = selector => panel.querySelector(selector);
  if (!ui.data) {
    const retry = field("[data-access-reload]");
    if (retry) retry.onclick = () => read(app, ui);
    return;
  }
  function pickNetwork() {
    ui.networkEditor = true;
    redraw(app, ui, "#console-lan-address");
  }
  function connect() {
    const address = preferredAddress(ui.data);
    if (!address) return pickNetwork();
    if (ui.data.lanEnabled && ui.data.address === address) return save(app, ui, { lanEnabled: true });
    return save(app, ui, { lanEnabled: true, address });
  }
  const toggle = field("#console-lan-enabled");
  toggle.onchange = () => toggle.checked ? connect() : save(app, ui, { lanEnabled: false });
  const direct = field("[data-lan-connect]");
  if (direct) direct.onclick = connect;
  const change = field("[data-network-edit]");
  if (change) change.onclick = pickNetwork;
  const select = field("#console-lan-address");
  if (select) {
    select.onchange = () => {
      if (ui.data.interfaces.some(item => item.address === select.value))
        return save(app, ui, { lanEnabled: true, address: select.value });
    };
    field("[data-network-cancel]").onclick = () => {
      ui.networkEditor = false;
      redraw(app, ui, "#console-lan-enabled");
    };
  }

  function closePassword() {
    ui.password = "";
    ui.passwordEditor = false;
    redraw(app, ui, "#console-password-edit");
  }
  field("[data-password-edit]").onclick = () => {
    if (ui.passwordEditor) return closePassword();
    ui.passwordEditor = true;
    redraw(app, ui, "#console-new-password");
  };
  const password = field("#console-new-password");
  if (!password) return;
  field("[data-password-cancel]").onclick = closePassword;
  const submit = field("[data-password-save]");
  password.value = ui.password;
  password.oninput = () => {
    ui.password = password.value;
    submit.disabled = ui.saving || !ui.password;
  };
  const eye = field("[data-access-eye]");
  eye.onclick = () => togglePassword(password, eye, "访问密码");
  field("[data-access-password-form]").onsubmit = event => {
    event.preventDefault();
    if (password.value) return save(app, ui, { password: password.value });
  };
  const remove = field("[data-password-remove]");
  if (remove) remove.onclick = () => app.dialog("移除控制台访问密码？",
    `<p>${ui.data.lanEnabled ? "移除后，能连到控制台地址的设备都可以免密码进入。" : "移除后，本机可以免密码进入控制台。"}</p>`,
    () => save(app, ui, { password: "" }), "移除密码", true);
}

export function bindConsoleAccess(app) {
  const panel = app.content.querySelector(panelSelector);
  if (!panel) return;
  const ui = app.consoleAccess ??= { password: "" };
  bindControls(app, ui, panel);
  return read(app, ui);
}
