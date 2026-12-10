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

function networkState(ui) {
  const saved = ui.data;
  const { lanEnabled, address } = ui.network ?? saved;
  const changed = lanEnabled !== saved.lanEnabled || (lanEnabled && address !== saved.address);
  const retry = !changed && lanEnabled && Boolean(address) && !saved.lanUrls.length;
  const available = saved.interfaces.some(item => item.address === address);
  return { lanEnabled, address, retry, available, canApply: retry || (changed && (!lanEnabled || available)) };
}

export function consoleAccessContent(app) {
  const ui = app.consoleAccess;
  const data = ui?.data;
  if (!data) return ui?.error
    ? `<p class="form-error" role="alert">${e(ui.error)}</p><button type="button" class="btn small" data-access-reload>重新读取访问设置</button>`
    : '<p class="muted" role="status">正在读取控制台访问设置…</p>';
  const network = networkState(ui);
  const waiting = ui.saving ? " disabled" : "";
  const status = data.lanUrls.length ? "已开放" : data.lanEnabled ? "已启用，尚未监听" : "仅本机";
  const options = data.interfaces.map(({ name, address }) =>
    `<option value="${e(address)}"${address === network.address ? " selected" : ""}>${e(name)} · ${e(address)}</option>`).join("");
  return `<div class="access-section">
    <div class="startup-switch"><label for="console-lan-enabled">局域网访问</label>
      <input id="console-lan-enabled" type="checkbox" role="switch" aria-describedby="console-lan-help"${network.lanEnabled ? " checked" : ""}${waiting}>
      <small id="console-lan-help">允许同一网络的设备通过选定的网卡访问控制台。</small></div>
    <dl class="access-addresses"><dt>当前状态</dt><dd>${status}</dd>
      <dt>本机地址</dt><dd><code>${e(data.localUrl)}</code></dd>
      ${data.lanUrls.length ? `<dt>局域网地址</dt><dd>${data.lanUrls.map(url => `<code>${e(url)}</code>`).join("")}</dd>` : ""}</dl>
    ${data.warning ? `<p class="access-warning" role="status">${e(data.warning)}</p>` : ""}
    ${network.lanEnabled ? `<label class="access-field" for="console-lan-address">监听网卡</label>
      <select id="console-lan-address"${waiting}><option value="">请选择 Wi-Fi 或有线网卡</option>
      ${network.address && !network.available ? `<option selected disabled value="${e(network.address)}">已保存或所选地址 · ${e(network.address)}（当前不可选）</option>` : ""}${options}</select>
      ${!options ? '<small>当前没有可选的网卡地址。连接网络后可刷新概览。</small>' : ""}
      ${!data.hasPassword ? '<small class="access-warning">能连到该地址的设备都可以免密码进入控制台。</small>' : ""}` : ""}
    <div class="access-actions"><button type="button" class="btn small" id="console-lan-apply"${!network.canApply || ui.saving ? " disabled" : ""}>${network.retry ? "重试监听" : "应用局域网设置"}</button>
      <small>保存后立即切换监听，WhaleLife 会继续运行。</small></div>
  </div>
  <form class="access-section" data-access-password-form>
    <div class="access-heading"><label for="console-new-password">控制台访问密码</label><span class="badge${data.hasPassword ? " green" : ""}">${data.hasPassword ? "已设置" : "未设置"}</span></div>
    <small>本机和局域网共用此密码。更改后需要重新进入控制台。</small>
    <div class="secret-input"><input type="password" id="console-new-password" autocomplete="new-password" placeholder="${data.hasPassword ? "输入新密码" : "输入访问密码"}"${waiting}>
      <button type="button" class="icon-btn" data-access-eye aria-label="显示访问密码" aria-pressed="false"${waiting}>${icon("eye")}</button></div>
    <div class="access-actions"><button type="submit" class="btn small" data-password-save${!ui.password || ui.saving ? " disabled" : ""}>${data.hasPassword ? "修改密码" : "设置密码"}</button>
      ${data.hasPassword ? `<button type="button" class="btn link small" data-password-remove${waiting}>移除密码</button>` : ""}</div>
  </form>${ui.error ? `<p class="form-error" role="alert">${e(ui.error)}</p>` : ""}`;
}

function redraw(app, ui) {
  if (app.consoleAccess !== ui) return;
  const panel = app.content.querySelector(panelSelector);
  if (!panel) return;
  const focused = globalThis.document?.activeElement;
  const focusId = focused?.id && panel.contains(focused) ? focused.id : "";
  panel.innerHTML = consoleAccessContent(app);
  bindControls(app, ui, panel);
  if (focusId) panel.querySelector("#" + focusId)?.focus({ preventScroll: true });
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
    if (ui.network || ui.password) data.revision = ui.data.revision;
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
  ui.saving = true;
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
      if (passwordChanged) {
        app.requireLogin(data.hasPassword ? "密码已保存，请输入新密码进入控制台。" : "密码已移除，请直接进入控制台。");
        return;
      }
      app.toast("密码设置已保存");
    } else {
      delete ui.network;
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
  const network = networkState(ui);
  const toggle = field("#console-lan-enabled");
  const select = field("#console-lan-address");
  function changeNetwork(lanEnabled, address) {
    ui.network = { lanEnabled, address };
    if (lanEnabled === ui.data.lanEnabled && (!lanEnabled || address === ui.data.address)) delete ui.network;
    redraw(app, ui);
  }
  toggle.onchange = () => changeNetwork(toggle.checked, network.address);
  if (select) select.onchange = () => changeNetwork(true, select.value);
  field("#console-lan-apply").onclick = () => {
    if (!network.canApply) return;
    const patch = { lanEnabled: network.lanEnabled };
    if (network.lanEnabled && !network.retry) patch.address = network.address;
    return save(app, ui, patch);
  };
  const password = field("#console-new-password");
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
