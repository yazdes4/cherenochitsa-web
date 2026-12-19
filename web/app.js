
"use strict";

const el = id => document.getElementById(id);
const api = "/web/api";
const remote = globalThis.cherenoRemote;
const assistantEndpoint = document.querySelector('meta[name="chereno-assistant"]')?.content.trim();
const accessStorage = "chereno-web-access";
const tabs = Array.from(document.querySelectorAll("[data-page]"));
const pages = [...tabs.map(tab => tab.dataset.page), "history"];
const modes = [["auto","Авто","авто"],["on","Всегда","вкл"],["off","Выкл","выкл"]];
const modeNames = { off:"Выключен", auto:"Авто", on:"Постоянно", regular:"Цикл" };
const outputs = [
  ["mist","Туман","туман"],["light","Свет","свет"],["exhaust","Вытяжка","вытяжка"]
];
const metrics = {
  air:[2,"%"],boxT:[3,"°C"],soil:[4,"%"],roomT:[13,"°C"],pressure:[5,"гПа"]
};
const zone = "Europe/Moscow";
const dateParts = new Intl.DateTimeFormat("ru-RU",{timeZone:zone,year:"numeric",month:"2-digit",day:"2-digit"});
const hourLabel = new Intl.DateTimeFormat("ru-RU",{timeZone:zone,hour:"2-digit",minute:"2-digit"});
const localClock = new Intl.DateTimeFormat("ru-RU",{hour:"2-digit",minute:"2-digit",second:"2-digit"});
const localDate = new Intl.DateTimeFormat("ru-RU",{day:"numeric",month:"long",year:"numeric"});
const monthLabel = new Intl.DateTimeFormat("ru-RU",{month:"long",year:"numeric",timeZone:"UTC"});
const dayLabel = new Intl.DateTimeFormat("ru-RU",{day:"numeric",month:"long",year:"numeric",timeZone:"UTC"});
const readingLabel = new Intl.DateTimeFormat("ru-RU",{timeZone:zone,day:"2-digit",month:"2-digit",hour:"2-digit",minute:"2-digit"});
const fixed = new Intl.NumberFormat("ru-RU",{minimumFractionDigits:1,maximumFractionDigits:1});
const rounded = new Intl.NumberFormat("ru-RU",{maximumFractionDigits:0});
const valueText = (value, unit, digits = true) => Number.isFinite(value)
  ? (digits ? fixed : rounded).format(value) + " " + unit : "—";
const boardDate = second => {
  const part = Object.fromEntries(dateParts.formatToParts(second * 1000).map(p => [p.type,p.value]));
  return [part.year,part.month,part.day].join("-");
};
function readAccess(storage) {
  try { return window[storage].getItem(accessStorage) || ""; } catch (_) { return ""; }
}

function storedKey() {
  return readAccess("localStorage") || readAccess("sessionStorage");
}

function saveKey(key) {
  let persisted = false;
  try {
    if (key) localStorage.setItem(accessStorage,key);
    else localStorage.removeItem(accessStorage);
    persisted = true;
  } catch (_) { /* Fall back to the current tab if the browser blocks persistent storage. */ }
  try {
    if (key && !persisted) sessionStorage.setItem(accessStorage,key);
    else sessionStorage.removeItem(accessStorage);
  } catch (_) { /* Access still works in memory. */ }
}

let accessKey = "", activeInvitation = null, snapshot = null, stateReceivedAt = null, generation = 0, page = "overview";
let reachable = false, sending = false, refreshing = false, chart = null, selected = -1;
let historyJob = null, trialSignature = "", historySource = null;
let fullscreenChart = null;
const dayLogs = new Map();
const outputRows = new Map();
const quickControls = Array.from(document.querySelectorAll("[data-toggle]"));
const controlTabs = Array.from(document.querySelectorAll("[data-control]"));
const chartViews = { overview:{metric:"air",period:"24"}, history:{metric:"air",period:"24"} };
let controlCategory = "mist", trials = [], calendarDate = boardDate(Date.now() / 1000);
let forecastTrialId = "";
let trialProtocols = globalThis.cherenoTrialProtocols || {};
const localPlants = new Map();
if (!globalThis.cherenoTrialProtocols) {
  fetch("./web/trial-protocols.json").then(response => {
    if (!response.ok) throw new Error("Справочник недоступен");
    return response.json();
  }).then(data => {
    trialProtocols = data;
    renderCalendar();
    if (el("forecast-dialog").open) renderTrialForecast();
  }).catch(() => {});
}

function localPreference(key,value) {
  try {
    if (value === undefined) return localStorage.getItem(key);
    localStorage.setItem(key,value);
  } catch (_) { /* Preferences work for the current visit. */ }
}

function setTheme(value) {
  const theme = ["light","dark"].includes(value) ? value : "system";
  document.documentElement.dataset.theme = theme;
  for (const field of document.querySelectorAll("[data-theme-choice]")) field.value = theme;
  el("theme-color")?.setAttribute("content",getComputedStyle(document.documentElement).getPropertyValue("--ink").trim());
  localPreference("chereno-theme",theme);
  drawChart();
}

function setLayout(value) {
  const layout = ["grid","list","analytics"].includes(value) ? value : "instrument";
  document.documentElement.dataset.layout = layout;
  el("layout-choice").value = layout;
  localPreference("chereno-layout",layout);
  if (page === "overview") placeHistory();
}

function navigate(next) {
  if (location.hash === "#" + next) switchPage(next);
  else location.hash = next;
}

function renderClock() {
  const now = new Date();
  el("clock").textContent = localClock.format(now);
  el("today-date").textContent = localDate.format(now);
}

function message(id,text,error = false) {
  el(id).textContent = text;
  el(id).classList.toggle("error",error);
}

async function request(path, options = {}) {
  if (remote) return remote.request(path, options);
  const { body, timeout = 8500, signal } = options;
  const controller = new AbortController();
  const cancel = () => controller.abort();
  if (signal?.aborted) throw new DOMException("Отменено","AbortError");
  signal?.addEventListener("abort",cancel,{once:true});
  const timer = setTimeout(cancel,timeout);
  try {
    const headers = { "X-Key":accessKey };
    if (body) headers["Content-Type"] = "application/json";
    const result = await fetch(api + path,{
      method:body ? "POST" : "GET",body:body ? JSON.stringify(body) : undefined,
      headers,cache:"no-store",signal:controller.signal
    });
    if (path.startsWith("/log?") && Number(result.headers.get("Content-Length")) > 1024 * 1024) {
      throw new Error("Дневной журнал слишком большой для просмотра.");
    }
    const raw = await result.text();
    if (result.ok && path.startsWith("/log?")) return raw;
    let payload;
    try { payload = JSON.parse(raw); } catch (_) { payload = {msg:raw}; }
    if (!result.ok) {
      const text = result.status === 401 ? "Ключ не принят. Проверьте приглашение." : payload?.msg;
      const error = new Error(text || "Ошибка связи с установкой");
      error.status = result.status;
      throw error;
    }
    return payload;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort",cancel);
  }
}

function inviteKey(profile) {
  if (!profile || profile.v !== 2 || !["viewer","operator"].includes(profile.role) ||
      !/^[0-9a-f]{24}$/.test(profile.device || "") || typeof profile.key !== "string") {
    throw new Error("Нужно персональное приглашение для просмотра или оператора.");
  }
  const bytes = atob(profile.key);
  if (bytes.length !== 32) throw new Error("Приглашение повреждено.");
  return Array.from(bytes,b => b.charCodeAt(0).toString(16).padStart(2,"0")).join("");
}

async function readInvitation(file) {
  if (file.size > 16384) throw new Error("Файл приглашения слишком большой.");
  if (file.size === 0) throw new Error("Файл пустой. Сохраните приглашение через «Доступ и ВК» ещё раз.");
  let bytes;
  try { bytes = new Uint8Array(await file.arrayBuffer()); }
  catch (_) { throw new Error("Не удалось прочитать файл. Сохраните его на устройство и откройте снова."); }
  const encoding = bytes[0] === 255 && bytes[1] === 254 ? "utf-16le" :
    bytes[0] === 254 && bytes[1] === 255 ? "utf-16be" : "utf-8";
  let raw;
  try { raw = new TextDecoder(encoding,{fatal:true}).decode(bytes).trim(); }
  catch (_) { throw new Error("Не удалось прочитать кодировку приглашения. Сохраните его в Android через «Доступ и ВК»."); }
  let profile;
  try {
    profile = JSON.parse(raw);
    if (typeof profile === "string") profile = JSON.parse(profile);
  } catch (_) {
    throw new Error("Файл не содержит корректный JSON. Выберите файл, сохранённый через «Доступ и ВК → Сохранить приглашение».");
  }
  if (profile?.invitation && typeof profile.invitation === "object") profile = profile.invitation;
  if (!profile || Array.isArray(profile) || typeof profile !== "object" ||
      profile.v !== 2 || typeof profile.key !== "string" || typeof profile.device !== "string") {
    throw new Error("В файле нет персонального приглашения. Создайте приглашение наблюдателя или оператора.");
  }
  return profile;
}

function setLoginPending(pending) {
  el("login-submit").disabled = el("invite").disabled = pending;
  const retry = el("retry-access");
  if (retry) retry.disabled = pending;
}

function updateSavedAccess() {
  const actions = el("saved-access");
  if (actions) actions.hidden = !storedKey();
}

function logout({forget = true} = {}) {
  if (fullscreenChart) {
    fullscreenChart = null;
    el("full-chart").close();
  }
  closeAssistantSession();
  generation++;
  historyJob?.controller.abort();
  dayLogs.clear();
  accessKey = "";
  activeInvitation = null;
  remote?.close();
  if (forget) saveKey("");
  snapshot = null;
  stateReceivedAt = null;
  chart = null;
  historySource = null;
  selected = -1;
  reachable = false;
  trialSignature = "";
  page = "overview";
  el("trial-list").replaceChildren();
  trials = [];
  if (el("notes-dialog").open) el("notes-dialog").close();
  if (el("forecast-dialog").open) el("forecast-dialog").close();
  forecastTrialId = "";
  for (const id of ["panel","tabs","top"]) el(id).hidden = true;
  el("login").hidden = false;
  el("key").value = "";
  if (el("manual-key")) el("manual-key").value = "";
  el("target").value = "";
  setLoginPending(false);
  updateSavedAccess();
  message("command-status","");
}

async function login(value) {
  if (el("login-submit").disabled) return;
  const key = remote ? "" : value.trim().toLowerCase();
  if (!remote && !/^[0-9a-f]{64}$/.test(key)) {
    message("login-error","Проверьте ключ или откройте файл приглашения.",true);
    return;
  }
  const attempt = ++generation;
  setLoginPending(true);
  accessKey = key;
  message("login-error","Подключение…");
  try {
    const invitation = remote ? JSON.parse(value) : null;
    if (remote) await remote.open(invitation);
    await refreshState(attempt);
    if (attempt !== generation) return;
    activeInvitation = invitation;
    saveKey(invitation ? value : key);
    el("login").hidden = true;
    el("key").value = "";
    if (el("manual-key")) el("manual-key").value = "";
    for (const id of ["panel","tabs","top"]) el(id).hidden = false;
    el("assistant-open").hidden = !remote || !assistantEndpoint;
    switchPage(location.hash.slice(1));
  } catch (error) {
    if (attempt === generation) {
      logout({forget:false});
      message("login-error",networkMessage(error),true);
    }
  } finally {
    if (attempt === generation) setLoginPending(false);
  }
}

function connectWithSavedAccess() {
  const key = storedKey();
  if (key && !snapshot) login(key);
}

function networkMessage(error) {
  if (error.status === 403) return error.message;
  if (error.status === 401) return error.message;
  if (error.name === "AbortError" || error instanceof TypeError) return "Плата не ответила. Проверьте Wi‑Fi.";
  return error.message || "Плата не ответила.";
}

function canControl() { return snapshot?.permissions?.canControl === true; }

function updateControls() {
  const allowed = canControl();
  const enabled = allowed && reachable && !sending;
  tabs.find(tab => tab.dataset.page === "controls").hidden = !allowed;
  for (const button of controlTabs) button.setAttribute("aria-pressed",String(button.dataset.control === controlCategory));
  for (const [key] of outputs) {
    const row = outputRows.get(key);
    const output = snapshot?.[key];
    const mode = output?.mode;
    const active = key === "exhaust" ? output?.pct > 0 : output?.on;
    const armed = key === "exhaust" ? Boolean(mode && mode !== "off") : Boolean(output?.en ?? (mode && mode !== "off"));
    const quick = quickControls.find(button => button.dataset.toggle === key);
    quick.disabled = !enabled;
    quick.dataset.active = String(armed);
    el("quick-" + key).textContent = active ? (key === "light" ? "горит" : key === "exhaust" ? "работает · " + output.pct + "%" : "работает")
      : armed ? "ожидание" : key === "exhaust" ? "выключена" : "выключен";
    row.card.hidden = key !== controlCategory;
    row.state.textContent = output ? (modeNames[mode] || "—") + " · " +
      (key === "exhaust" ? valueText(output.pct,"%",false) : active ? "Работает" : "Не работает") : "—";
    row.modes.hidden = !allowed;
    for (const button of row.modes.children) {
      button.disabled = !enabled;
      button.setAttribute("aria-pressed",String(button.dataset.mode === mode));
    }
  }
  el("target-form").hidden = !allowed || controlCategory !== "mist";
  el("vent").hidden = !allowed || controlCategory !== "exhaust";
  el("vent").disabled = !enabled;
  el("target").disabled = !enabled;
  el("target-form").querySelector("button").disabled = !enabled;
  if (el("target").value === "" && Number.isFinite(snapshot?.targetRh)) el("target").value = snapshot.targetRh;
}

function renderTrials(items) {
  const signature = JSON.stringify(items);
  if (trialSignature === signature) return;
  trialSignature = signature;
  trials = items;
  renderCalendar();
  const list = el("trial-list");
  const open = new Set(Array.from(list.querySelectorAll("details[open]"), d => d.dataset.id));
  list.replaceChildren();
  if (items.length === 0) {
    const empty = document.createElement("p");
    empty.className = "subtle";
    empty.textContent = "Опытов пока нет.";
    list.append(empty);
    return;
  }
  for (const trial of items) {
    const details = document.createElement("details");
    details.className = "card";
    details.dataset.id = String(trial.id);
    details.open = open.has(details.dataset.id);
    const label = document.createElement("summary");
    label.textContent = trial.name;
    const dates = document.createElement("p");
    dates.className = "subtle";
    dates.textContent = [trial.start,trial.span].filter(Boolean).join(" · ");
    const notes = document.createElement("ul");
    for (const entry of trial.notes || []) {
      const note = document.createElement("li");
      note.textContent = entry.day + " · " + entry.text;
      notes.append(note);
    }
    const openCalendar = document.createElement("button");
    openCalendar.className = "text-button";
    openCalendar.type = "button";
    openCalendar.textContent = "Открыть календарь";
    openCalendar.addEventListener("click",() => {
      forecastTrialId = String(trial.id);
      calendarDate = trialDay(trial.start) || boardDate(Date.now() / 1000);
      calendarView(true);
    });
    details.append(label,dates,openCalendar);
    if (notes.children.length) details.append(notes);
    list.append(details);
  }
}

function trialDay(value) {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value || "")) return value;
  const match = /^(\d{2})\.(\d{2})\.(\d{4})$/.exec(value || "");
  return match ? [match[3],match[2],match[1]].join("-") : "";
}

function plantStorageKey(trial) {
  return "chereno-web-plant:" + (activeInvitation?.room || location.origin) + ":" + trial.id;
}

function trialPlant(trial) {
  const key = plantStorageKey(trial);
  return localPlants.get(key) ?? localPreference(key) ?? "";
}

function trialChecks(trial) {
  const start = Date.parse(trialDay(trial.start) + "T00:00:00Z");
  if (!Number.isFinite(start)) return [];
  const date = day => new Date(start + day * 86400000).toISOString().slice(0,10);
  return (trialProtocols[trialPlant(trial)]?.checks || []).map(check => ({
    ...check, first:date(check.day), last:date(check.through ?? check.day)
  }));
}

function renderTrialForecast() {
  const selector = el("forecast-trial"), plant = el("forecast-plant"), content = el("forecast-content");
  const trial = trials.find(item => String(item.id) === forecastTrialId) || trials[0];
  selector.replaceChildren(...trials.map(item => new Option(item.name,String(item.id))));
  const catalog = Object.entries(trialProtocols).sort((a,b) => a[1].label.localeCompare(b[1].label,"ru"));
  plant.replaceChildren(new Option("Выбрать растение",""),...catalog.map(([key,data]) => new Option(data.label,key)));
  selector.disabled = !trial;
  plant.disabled = !trial || !catalog.length;
  content.replaceChildren();
  const row = (value,bold = false) => {
    const element = document.createElement(bold ? "strong" : "p");
    element.textContent = value;
    content.append(element);
  };
  if (!trial) { row("Опытов пока нет."); return; }
  selector.value = forecastTrialId = String(trial.id);
  plant.value = trialPlant(trial);
  const protocol = trialProtocols[plant.value];
  if (!protocol) { row(catalog.length ? "Выберите растение для прогноза." : "Справочник недоступен."); return; }
  for (const [label,value] of [["Материал",protocol.material],["Укоренение",protocol.rooting],
    ["Условия опыта",protocol.conditions],["Результат опыта",protocol.result]]) {
    if (value) { row(label,true); row(value); }
  }
  row("Контрольные проверки",true);
  if (!protocol.checks.length) row("В опыте не указали сроки проверок.");
  for (const check of protocol.checks) {
    const dates = trialChecks(trial).find(item => item.day === check.day && item.text === check.text);
    const format = day => dayLabel.format(new Date(day + "T00:00:00Z"));
    const label = dates ? format(dates.first) + (dates.first === dates.last ? "" : " – " + format(dates.last))
      : (check.through ? check.day + "–" + check.through : check.day) + "-й день";
    row(label + " · " + check.text);
  }
}

el("calendar-forecast").addEventListener("click",() => {
  renderTrialForecast();
  el("forecast-dialog").showModal();
});
el("forecast-trial").addEventListener("change",event => {
  forecastTrialId = event.target.value;
  renderTrialForecast();
});
el("forecast-plant").addEventListener("change",event => {
  const trial = trials.find(item => String(item.id) === forecastTrialId);
  if (!trial) return;
  const key = plantStorageKey(trial);
  localPlants.set(key,event.target.value);
  localPreference(key,event.target.value);
  renderTrialForecast();
  renderCalendar();
});

function calendarView(month) {
  el("show-month").setAttribute("aria-pressed",String(month));
  el("show-trials").setAttribute("aria-pressed",String(!month));
  el("calendar-month").hidden = el("calendar-actions").hidden = !month;
  el("trial-list").hidden = month;
  if (month) renderCalendar();
}

function renderCalendar() {
  const [year,month] = calendarDate.split("-").map(Number);
  const first = new Date(Date.UTC(year,month - 1,1));
  const offset = (first.getUTCDay() + 6) % 7;
  const total = new Date(Date.UTC(year,month,0)).getUTCDate();
  const today = boardDate(Date.now() / 1000);
  const dates = new Set(trials.flatMap(trial => (trial.notes || []).map(note => trialDay(note.day))));
  const checks = trials.flatMap(trialChecks);
  const grid = el("month-days");
  el("month-title").textContent = monthLabel.format(first).replace(/^./,letter => letter.toUpperCase());
  grid.replaceChildren();
  for (let i = 0; i < offset; i++) grid.append(document.createElement("span"));
  for (let day = 1; day <= total; day++) {
    const date = new Date(Date.UTC(year,month - 1,day));
    const key = date.toISOString().slice(0,10);
    const button = document.createElement("button");
    button.type = "button";
    button.className = "day";
    button.textContent = day;
    const check = checks.some(item => item.first <= key && key <= item.last);
    button.setAttribute("aria-label",dayLabel.format(date) + (dates.has(key) ? ", есть заметки" : "") +
      (check ? ", контрольная проверка" : ""));
    button.setAttribute("aria-pressed",String(key === calendarDate));
    if (key === today) button.setAttribute("aria-current","date");
    if (dates.has(key)) button.dataset.notes = "";
    if (check) button.dataset.check = "";
    button.addEventListener("click",() => { calendarDate = key; showNotes(); });
    grid.append(button);
  }
}

function changeMonth(delta) {
  const [year,month,day] = calendarDate.split("-").map(Number);
  const last = new Date(Date.UTC(year,month + delta,0)).getUTCDate();
  calendarDate = new Date(Date.UTC(year,month - 1 + delta,Math.min(day,last))).toISOString().slice(0,10);
  renderCalendar();
}

function showNotes() {
  el("notes-title").textContent = dayLabel.format(new Date(calendarDate + "T00:00:00Z"));
  const body = el("day-notes");
  body.replaceChildren();
  for (const trial of trials) {
    const notes = (trial.notes || []).filter(note => trialDay(note.day) === calendarDate);
    const checks = trialChecks(trial).filter(check => check.first <= calendarDate && calendarDate <= check.last);
    if (!notes.length && !checks.length) continue;
    const title = document.createElement("strong");
    title.textContent = trial.name;
    const list = document.createElement("ul");
    for (const note of notes) {
      const entry = document.createElement("li");
      entry.textContent = note.text;
      list.append(entry);
    }
    for (const check of checks) {
      const entry = document.createElement("li");
      entry.textContent = "Проверка · " + check.text;
      list.append(entry);
    }
    body.append(title,list);
  }
  if (!body.children.length) {
    const empty = document.createElement("p");
    empty.className = "subtle";
    empty.textContent = "Записей за этот день пока нет.";
    body.append(empty);
  }
  el("notes-dialog").showModal();
  el("notes-dialog").addEventListener("close",renderCalendar,{once:true});
}

async function refreshState(attempt) {
  const started = performance.now();
  const data = await request("/state");
  if (attempt === generation) showState(data, Math.round(performance.now() - started));
}

function showState(data, latencyMs) {
  if (!data || !["operator","viewer"].includes(data.permissions?.role)) {
    throw new Error("Веб-панель принимает приглашения оператора и просмотра.");
  }
  const previousTarget = snapshot?.targetRh;
  const sdBecameReady = snapshot && !snapshot.sd?.ok && data.sd?.ok;
  snapshot = data;
  stateReceivedAt = new Date().toISOString();
  reachable = true;
  el("connection-text").classList.remove("offline");
  el("transport").classList.remove("offline");
  el("connection-text").textContent = "На связи";
  el("transport").textContent = remote ? "Интернет · защищённое соединение" : "Домашняя сеть · ESP32-S3";
  if (!canControl() && page === "controls") switchPage("overview");
  el("role-info").textContent = canControl() ? "Оператор может просматривать показания и управлять туманом, светом и вытяжкой." : "Приглашение наблюдателя даёт доступ к показаниям, истории и календарю.";
  el("wifi-name").textContent = data.wifi?.ssid || "Сеть не указана";
  el("wifi-signal").textContent = data.wifi?.ok ? valueText(data.wifi.rssi,"дБм",false) : "—";
  el("wifi-ip").textContent = data.wifi?.ip || "";
  el("wifi-tx").textContent = Number.isFinite(data.wifi?.tx) ? "TX " + valueText(data.wifi.tx,"дБм",false) : "";
  el("state-ping").textContent = "Пинг " + latencyMs + " мс";
  el("humidity").textContent = valueText(data.air?.h,"%");
  el("temperature").textContent = valueText(data.air?.t,"°C");
  el("target-now").textContent = Number.isFinite(data.targetRh) ? "Цель " + valueText(data.targetRh,"%",false) : "";
  el("soil").textContent = data.soil?.ok ? valueText(data.soil.pct,"%",false) : "—";
  el("soil-detail").textContent = data.soil?.ok ? "ADC " + (data.soil.raw ?? "—") : "нет датчика";
  el("room").textContent = valueText(data.room?.t,"°C");
  el("room-humidity").textContent = "влажность " + valueText(data.room?.h,"%");
  el("pressure").textContent = valueText(data.pressure?.mmhg ?? data.pressure?.hpa * .750062,"").trim();
  const {ml,tankL,rate} = data.water || {};
  const liters = Number.isFinite(ml) ? valueText(ml / 1000,"л") : "—";
  const capacity = valueText(tankL,"л");
  el("water").textContent = liters;
  el("tank-detail").textContent = "бак " + capacity;
  el("tank-water").textContent = liters + " / " + capacity;
  const percent = tankL > 0 && Number.isFinite(ml) ? Math.round(Math.max(0,Math.min(100,ml / (10 * tankL)))) : 0;
  el("water-level").value = percent;
  el("water-level").classList.toggle("low",percent < 30);
  el("water-detail").textContent = Number.isFinite(ml) ? [
    percent + "%", rate > 0 && "тумана хватит примерно на " + valueText(ml / rate / 60,"ч"),
    Number.isFinite(rate) && "расход " + valueText(rate,"мл/мин")
  ].filter(Boolean).join(" · ") : "";
  const {h,t} = data.air || {};
  renderDial(h,t,data.targetRh);
  const gamma = h > 0 && h <= 100 && Number.isFinite(t) ? Math.log(h / 100) + 17.62 * t / (243.12 + t) : NaN;
  el("dew-point").textContent = valueText(243.12 * gamma / (17.62 - gamma),"°C");
  el("board-summary").textContent = [
    data.sd && "SD " + (data.sd.text || (data.sd.ok ? "ок" : "нет")),
    Number.isFinite(data.uptime) && "работает " + uptimeLabel(data.uptime),
    Number.isFinite(data.chip) && "чип " + valueText(data.chip,"°C")
  ].filter(Boolean).join(" · ");
  if ((el("target").value === "" || Number(el("target").value) === previousTarget) &&
      document.activeElement !== el("target") && Number.isFinite(data.targetRh)) el("target").value = data.targetRh;
  updateControls();
  renderTrials(Array.isArray(data.exps) ? data.exps : []);
  if (sdBecameReady && chartViews[page] && !historyJob) {
    historySource = null;
    loadHistory();
  }
}

function renderDial(humidity,temperature,target) {
  const known = Number.isFinite(humidity);
  const dial = el("dial-humidity").closest(".dial");
  dial.dataset.level = !known ? "missing" : humidity < target - 3 ? "low" : humidity > target + 3 ? "high" : "normal";
  el("dial-humidity").textContent = known ? fixed.format(humidity) : "—";
  el("dial-target").textContent = Number.isFinite(target) ? "цель " + valueText(target,"%",false) : "";
  el("dial-temperature").textContent = Number.isFinite(temperature) ? "В установке " + valueText(temperature,"°C") : "В установке —";
  el("dial-arc").toggleAttribute("hidden",!known || humidity <= 0);
  el("dial-arc").setAttribute("stroke-dasharray",Math.max(0,Math.min(100,humidity || 0)) * .72222 + " 100");
  el("dial-mark").toggleAttribute("hidden",!Number.isFinite(target));
  el("dial-mark").setAttribute("transform","rotate(" + (140 + (target || 0) * 2.6) + " 116 116)");
}

function uptimeLabel(seconds) {
  const mins = Math.floor(seconds / 60);
  const days = Math.floor(mins / 1440);
  const hours = Math.floor(mins / 60) % 24;
  return [days && days + " д", hours && hours + " ч", mins % 60 + " мин"].filter(Boolean).join(" ");
}

function disconnectStatus(error) {
  reachable = false;
  if (error.status === 401 || error.status === 403) {
    logout({forget:false});
    message("login-error",networkMessage(error),true);
    return;
  }
  el("connection-text").classList.add("offline");
  el("transport").classList.add("offline");
  el("connection-text").textContent = "Нет связи";
  el("transport").textContent = "Связь прервана";
  el("state-ping").textContent = "Пинг —";
  el("dew-point").textContent = "—";
  updateControls();
}

async function refresh() {
  if (!snapshot || refreshing || sending || document.hidden) return;
  const attempt = generation;
  refreshing = true;
  try {
    await refreshState(attempt);
  } catch (error) {
    if (attempt === generation) disconnectStatus(error);
  } finally {
    refreshing = false;
  }
}

async function command(text) {
  if (!canControl() || !reachable || sending) return;
  const attempt = generation;
  sending = true;
  updateControls();
  message("command-status","Отправляю…");
  try {
    const reply = await request("/cmd",{body:{cmd:text}});
    if (attempt === generation) message("command-status",reply.msg || "Готово");
  } catch (error) {
    if (attempt === generation) message("command-status",networkMessage(error),true);
  } finally {
    sending = false;
    if (attempt === generation) {
      updateControls();
      refresh();
    }
  }
}

for (const [key,title,noun] of outputs) {
  const row = document.createElement("div");
  row.className = "card setting";
  const heading = document.createElement("h3");
  heading.textContent = title;
  const state = document.createElement("p");
  const buttons = document.createElement("div");
  buttons.className = "modes";
  buttons.setAttribute("role","group");
  buttons.setAttribute("aria-label",title);
  for (const [mode,label,tail] of modes) {
    const button = document.createElement("button");
    button.type = "button";
    button.dataset.mode = mode;
    button.textContent = label;
    button.addEventListener("click",() => command(noun + " " + tail));
    buttons.append(button);
  }
  row.append(heading,state,buttons);
  outputRows.set(key,{card:row,state,modes:buttons});
  el("actuators").append(row);
}

function switchPage(requested) {
  if (!snapshot) return;
  const desired = pages.includes(requested) && (requested !== "controls" || canControl()) ? requested : "overview";
  if (desired !== page) {
    historyJob?.controller.abort();
    window.scrollTo(0,0);
  }
  page = desired;
  for (const id of pages) el(id).hidden = id !== page;
  for (const tab of tabs) {
    const current = tab.dataset.page === (page === "history" ? "more" : page);
    if (current) tab.setAttribute("aria-current","page");
    else tab.removeAttribute("aria-current");
  }
  el("command-status").hidden = page !== "controls" && page !== "overview";
  if (chartViews[page]) {
    placeHistory();
    el("metric").value = chartViews[page].metric;
    el("period").value = chartViews[page].period;
    syncChartControls();
    loadHistory();
  }
}

function placeHistory() {
  const archive = page === "history";
  const holder = archive ? "archive-chart" :
    el("layout-choice").value === "analytics" ? "overview-history-top" : "overview-history";
  el(fullscreenChart ? "full-chart" : holder).append(el("history-card"));
  el("archive-filters").hidden = !archive;
  el("overview-metrics").hidden = el("overview-hours").hidden = archive;
  drawChart();
}

function syncChartControls() {
  const metric = el("metric");
  const preview = page === "overview";
  const temperature = metric.value === "boxT";
  const title = preview ? (temperature ? "Температура" : "Влажность и почва") : metric.selectedOptions[0]?.textContent;
  el("chart-title").textContent = title;
  el("chart-legend").hidden = !preview;
  el("chart-main").textContent = temperature ? "В установке" : "Влажность воздуха";
  el("chart-extra").textContent = temperature ? "В комнате" : "Почва";
  for (const button of document.querySelectorAll("[data-metric],[data-hours]")) {
    button.setAttribute("aria-pressed",String(button.dataset.metric === metric.value || button.dataset.hours === el("period").value));
  }
}

function chartSelection() {
  if (fullscreenChart) {
    syncChartControls();
    loadHistory();
    return;
  }
  if (!chartViews[page]) return;
  chartViews[page] = {metric:el("metric").value,period:el("period").value};
  syncChartControls();
  loadHistory();
}

function parseDayLogs(logs) {
  const rows = [];
  for (const text of logs) {
    for (const line of text.split(/\r?\n/)) {
      const fields = line.split(";");
      const time = Number(fields[0]);
      if ((fields.length === 13 || fields.length === 15) && Number.isSafeInteger(time) && time > 0) {
        rows.push({time,fields});
      }
    }
  }
  return rows;
}

function historySeries(metric,{begin,end,ram,rows}) {
  const [column,unit] = metrics[metric];
  const bins = Math.min(120,Math.floor((end - begin) / 60));
  const sums = new Float64Array(bins), counts = new Uint32Array(bins), last = new Float64Array(bins);
  const take = (time,value) => {
    if (!(time >= begin && time < end) || !Number.isFinite(value)) return;
    if (unit === "%" && (value < 0 || value > 100)) return;
    if (unit === "°C" && (value < -50 || value > 125)) return;
    if (unit === "гПа" && (value < 300 || value > 1150)) return;
    const pos = Math.min(bins - 1,Math.floor((time - begin) * bins / (end - begin)));
    sums[pos] += value;
    counts[pos]++;
    last[pos] = Math.max(last[pos],time);
  };
  for (const row of rows) {
    const field = row.fields[column]?.trim() || "";
    if (field !== "") take(row.time,Number(field.replace(",",".")));
  }
  const fromRam = ram?.[metric] || [];
  const archiveCounts = counts.slice();
  for (let i = 0; i < fromRam.length; i++) {
    const time = end - ram.minutes * 60 * (1 - (i + 0.5) / fromRam.length);
    const pos = Math.floor((time - begin) * bins / (end - begin));
    if (pos >= 0 && pos < bins && !archiveCounts[pos]) take(time,fromRam[i]);
  }
  return {unit,values:Array.from(sums,(value,i) => counts[i] ? value / counts[i] : null),last};
}

function renderHistory(loading = "") {
  if (!historySource) return;
  const {begin,end} = historySource;
  const metric = el("metric").value;
  const {unit,values,last} = historySeries(metric,historySource);
  const comparison = page === "overview" ? historySeries(metric === "boxT" ? "roomT" : "soil",historySource) : null;
  chart = {begin,end,unit,values,last,comparison,calendarDay:historySource.calendarDay};
  const latest = values.reduce((i,value,pos) => Number.isFinite(value) || Number.isFinite(comparison?.values[pos]) ? pos : i,-1);
  selected = latest;
  el("cursor").max = values.length - 1;
  el("cursor-field").hidden = latest < 0;
  el("csv").hidden = !historySource.csv;
  message("chart-status",loading || historySource.warning || (latest < 0 ? "За этот период нет замеров." : ""));
  selectSample(latest);
}

async function readDayLog(day,signal) {
  const cached = dayLogs.get(day);
  if (cached && Date.now() - cached.loaded < 120000) return cached;
  let text;
  for (let attempt = 0; ; attempt++) {
    try {
      text = await request("/log?arg=" + encodeURIComponent(day ? "день " + day : "общий"),{signal,timeout:30000});
      break;
    } catch (error) {
      if (signal.aborted || error.status === 401 || error.status === 403) throw error;
      if (error.status === 503 && attempt < 2) {
        await new Promise(resolve => setTimeout(resolve,350 * (attempt + 1)));
        continue;
      }
      if (cached) return {...cached,fromMemory:true};
      throw error;
    }
  }
  if (signal.aborted) throw new DOMException("Отменено","AbortError");
  const received = parseDayLogs([text]);
  const rows = new Map(cached?.rows.map(row => [row.time,row]));
  for (const row of received) rows.set(row.time,row);
  const entry = {text,rows:[...rows.values()],loaded:Date.now(),fromMemory:rows.size > new Set(received.map(row => row.time)).size};
  dayLogs.delete(day);
  dayLogs.set(day,entry);
  if (dayLogs.size > 3) dayLogs.delete(dayLogs.keys().next().value);
  return entry;
}

async function loadHistory() {
  if (!snapshot) return;
  const preview = page === "overview";
  const period = el("period").value;
  const isDate = period === "date";
  const date = el("date").value;
  el("date-field").hidden = !isDate;
  if (isDate && !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    historyJob?.controller.abort();
    chart = null;
    el("csv").hidden = true;
    el("cursor-field").hidden = true;
    message("chart-value","");
    message("chart-status","Выберите дату.");
    drawChart();
    return;
  }
  const key = page + ":" + period + ":" + (isDate ? date : "");
  if (historyJob?.key === key && !historyJob.controller.signal.aborted) {
    if (historySource?.key === key) renderHistory("Загрузка истории с SD-карты…");
    return;
  }
  historyJob?.controller.abort();
  if (historySource?.key === key && Date.now() - historySource.loaded < 30000) {
    renderHistory();
    return;
  }
  const job = {key,controller:new AbortController()};
  historyJob = job;
  const {signal} = job.controller;
  const attempt = generation;
  const current = () => !signal.aborted && attempt === generation && historyJob === job;
  const open = isDate ? Date.parse(date + "T00:00:00+03:00") / 1000 : null;
  const end = isDate ? open + 86400 : Math.floor(Date.now() / 60000) * 60;
  const begin = isDate ? open : end - Number(period) * 3600;
  chart = null;
  el("csv").hidden = true;
  el("cursor-field").hidden = true;
  message("chart-value","");
  message("chart-status","Загрузка истории…");
  drawChart();
  try {
    const source = {key,begin,end,ram:null,warning:"",csv:"",rows:[],loaded:0,calendarDay:isDate};
    if (isDate) {
      let log;
      try { log = await readDayLog(date,signal); }
      catch (error) { if (error.status !== 404 || signal.aborted) throw error; }
      if (!log?.rows.some(row => row.time >= begin && row.time < end)) {
        const common = await readDayLog("",signal);
        const rows = common.rows.filter(row => row.time >= begin && row.time < end);
        const header = common.text.split(/\r?\n/,1)[0];
        log = {...common,rows,text:rows.length ? [header,...rows.map(row => row.fields.join(";"))].join("\n") : ""};
      }
      source.csv = log.text;
      source.rows = log.rows;
      if (log.fromMemory) source.warning = "На графике также показаны записи, ранее полученные в этой вкладке.";
    } else {
      try {
        source.ram = await request("/hist?h=" + period,{signal,timeout:preview ? 5500 : 8500});
      } catch (error) {
        if (signal.aborted || error.status === 401 || error.status === 403) throw error;
        source.warning = "Оперативная история недоступна.";
      }
      if (!current()) return;
      const days = new Set([boardDate(begin),boardDate(end - 1)]);
      if (snapshot?.sd?.ok) {
        historySource = source;
        renderHistory("Загрузка истории с SD-карты…");
        let archiveError = false;
        let fromMemory = false;
        const missingDays = new Set(days);
        for (const day of days) {
          try {
            const log = await readDayLog(day,signal);
            if (!current()) return;
            const rows = log.rows.filter(row => row.time >= begin && row.time < end && boardDate(row.time) === day);
            if (rows.length) missingDays.delete(day);
            source.rows = source.rows.concat(rows);
            fromMemory ||= log.fromMemory;
            renderHistory("Загрузка истории с SD-карты…");
          }
          catch (error) {
            if (signal.aborted || error.status === 401 || error.status === 403) throw error;
            if (error.status !== 404) archiveError = true;
          }
        }
        if (missingDays.size) {
          try {
            const common = await readDayLog("",signal);
            if (!current()) return;
            source.rows.push(...common.rows.filter(row => row.time >= begin && row.time < end && missingDays.has(boardDate(row.time))));
            fromMemory ||= common.fromMemory;
          } catch (error) {
            if (signal.aborted || error.status === 401 || error.status === 403) throw error;
            if (error.status !== 404) archiveError = true;
          }
        }
        if (source.rows.some(row => row.time >= begin && row.time < end)) source.warning = "";
        if (archiveError) source.warning = "Часть истории с SD-карты недоступна.";
        if (fromMemory) source.warning = "На графике также показаны записи, ранее полученные в этой вкладке.";
      } else {
        source.rows = [...days].flatMap(day => dayLogs.get(day)?.rows || []);
        source.warning = "SD-карта недоступна.";
      }
    }
    if (!current()) return;
    source.loaded = Date.now();
    historySource = source;
    renderHistory();
  } catch (error) {
    if (!current()) return;
    if (error.status === 401 || error.status === 403) disconnectStatus(error);
    else message("chart-status",networkMessage(error),true);
  } finally {
    if (historyJob === job) historyJob = null;
  }
}

function selectSample(index) {
  selected = index;
  if (chart && index >= 0) {
    const time = chart.last[index] || chart.comparison?.last[index] ||
      chart.begin + (index + .5) * (chart.end - chart.begin) / chart.values.length;
    el("cursor").value = index;
    const value = chart.values[index];
    const combined = chart.comparison ? [valueText(value,chart.unit),valueText(chart.comparison.values[index],chart.unit)].join(" / ") :
      (Number.isFinite(value) ? valueText(value,chart.unit) : "нет замера");
    message("chart-value",readingLabel.format(time * 1000) + " МСК · " + combined);
  } else {
    message("chart-value","");
  }
  drawChart();
}

function drawChart() {
  const canvas = el("chart");
  const width = canvas.clientWidth, height = canvas.clientHeight;
  if (!width || !height) return;
  const pixelRatio = Math.min(2,window.devicePixelRatio || 1);
  canvas.width = Math.ceil(width * pixelRatio);
  canvas.height = Math.ceil(height * pixelRatio);
  if (!chart) return;
  const context = canvas.getContext("2d");
  if (!context) return;
  const theme = getComputedStyle(canvas);
  const color = key => theme.getPropertyValue(key).trim();
  const left = 50, right = width - 12, top = 18, bottom = height - 32;
  const observed = chart.values.concat(chart.comparison?.values || []).filter(Number.isFinite);
  const lo = observed.length ? Math.min(...observed) : 0;
  const hi = observed.length ? Math.max(...observed) : 100;
  const padding = Math.max(.5,(hi - lo) * .12);
  const percent = chart.unit === "%";
  const min = percent ? 0 : lo - padding;
  const max = percent ? 100 : hi + padding;
  const x = i => left + (right - left) * (i + .5) / chart.values.length;
  const y = value => bottom - (bottom - top) * (value - min) / (max - min);
  context.scale(pixelRatio,pixelRatio);
  context.font = "12px -apple-system, sans-serif";
  context.textBaseline = "middle";
  context.textAlign = "right";
  for (let i = 0; i <= 4; i++) {
    const v = min + i * (max - min) / 4;
    const yy = y(v);
    context.strokeStyle = color("--line");
    context.beginPath(); context.moveTo(left,yy); context.lineTo(right,yy); context.stroke();
    context.fillStyle = color("--mute");
    context.fillText(percent ? rounded.format(v) + "%" : fixed.format(v),left - 6,yy);
  }
  for (const fraction of [0,.5,1]) {
    const time = chart.begin + (chart.end - chart.begin) * fraction - (chart.calendarDay && fraction === 1 ? 60 : 0);
    context.textAlign = fraction === 0 ? "left" : fraction === 1 ? "right" : "center";
    context.fillText(hourLabel.format(time * 1000),left + (right - left) * fraction,bottom + 17);
  }
  function drawSeries(values,ink) {
    context.strokeStyle = context.fillStyle = color(ink);
    context.lineWidth = 2.3;
    context.lineJoin = "round";
    context.beginPath();
    values.forEach((value,i) => {
      if (!Number.isFinite(value)) return;
      if (Number.isFinite(values[i - 1])) {
        const middle = (x(i - 1) + x(i)) / 2;
        context.bezierCurveTo(middle,y(values[i - 1]),middle,y(value),x(i),y(value));
      } else {
        context.moveTo(x(i),y(value));
      }
    });
    context.stroke();
    values.forEach((value,i) => {
      if (Number.isFinite(value) && !Number.isFinite(values[i - 1]) && !Number.isFinite(values[i + 1])) {
        context.beginPath(); context.arc(x(i),y(value),2.3,0,Math.PI * 2); context.fill();
      }
    });
    const value = values[selected];
    if (Number.isFinite(value)) {
      context.beginPath(); context.arc(x(selected),y(value),4,0,Math.PI * 2); context.fill();
    }
  }
  if (selected >= 0) {
    context.strokeStyle = color("--mute");
    context.lineWidth = 1;
    context.beginPath(); context.moveTo(x(selected),top); context.lineTo(x(selected),bottom); context.stroke();
  }
  drawSeries(chart.values,"--green");
  if (chart.comparison) drawSeries(chart.comparison.values,"--sky");
}

el("period").addEventListener("change",chartSelection);
el("date").addEventListener("change",loadHistory);
el("metric").addEventListener("change",chartSelection);
for (const button of document.querySelectorAll("[data-metric],[data-hours]")) {
  button.addEventListener("click",() => {
    if (button.dataset.metric) el("metric").value = button.dataset.metric;
    else el("period").value = button.dataset.hours;
    chartSelection();
  });
}
el("cursor").addEventListener("input",() => selectSample(Number(el("cursor").value)));
el("chart").addEventListener("click",event => {
  if (!chart) return;
  const bounds = el("chart").getBoundingClientRect();
  const fraction = (event.clientX - bounds.left - 50) / (bounds.width - 62);
  selectSample(Math.max(0,Math.min(chart.values.length - 1,Math.floor(fraction * chart.values.length))));
});
el("csv").addEventListener("click",() => {
  if (!historySource?.csv) return;
  const blob = new Blob(["\uFEFF",historySource.csv],{type:"text/csv;charset=utf-8"});
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = "cherenochitsa-" + el("date").value + ".csv";
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url),30000);
});
window.addEventListener("resize",drawChart);
el("date").value = boardDate(Date.now() / 1000);

el("chart-expand")?.addEventListener("click",() => {
  if (fullscreenChart) return;
  fullscreenChart = {period:el("period").value,date:el("date").value,metric:el("metric").value};
  el("full-chart-date").max = boardDate(Date.now() / 1000);
  el("full-chart-date").value = fullscreenChart.period === "date" ? fullscreenChart.date : "";
  el("chart-live").hidden = fullscreenChart.period !== "date";
  el("full-chart").showModal();
  placeHistory();
  drawChart();
});
el("full-chart-date")?.addEventListener("change",event => {
  if (!event.target.value || !event.target.validity.valid) return;
  el("period").value = "date";
  el("date").value = event.target.value;
  el("chart-live").hidden = false;
  chartSelection();
});
el("chart-live")?.addEventListener("click",() => {
  el("period").value = fullscreenChart.period === "date" ? "24" : fullscreenChart.period;
  el("full-chart-date").value = "";
  el("chart-live").hidden = true;
  chartSelection();
});
el("chart-collapse")?.addEventListener("click",() => el("full-chart").close());
el("full-chart")?.addEventListener("close",() => {
  const previous = fullscreenChart;
  fullscreenChart = null;
  placeHistory();
  if (!previous || !snapshot) return;
  el("period").value = previous.period;
  el("date").value = previous.date;
  el("metric").value = previous.metric;
  syncChartControls();
  loadHistory();
});

el("logout").addEventListener("click",() => { logout(); message("login-error",""); });
el("forget-access")?.addEventListener("click",() => { logout(); message("login-error",""); });
el("retry-access")?.addEventListener("click",connectWithSavedAccess);
window.addEventListener("online",connectWithSavedAccess);
el("login-form").addEventListener("submit",event => { event.preventDefault(); login(el("key").value); });
el("manual-form")?.addEventListener("submit",async event => {
  event.preventDefault();
  try {
    const profile = remote.manualProfile(el("manual-room").value,el("manual-device").value,el("manual-key").value);
    await login(JSON.stringify(profile));
  } catch (error) {
    message("login-error",error.message,true);
  }
});
el("invite").addEventListener("change",async event => {
  const file = event.target.files[0];
  if (!file) return;
  try {
    const profile = await readInvitation(file);
    await login(remote ? JSON.stringify(profile) : inviteKey(profile));
  } catch (error) {
    message("login-error",error.message,true);
  } finally {
    el("invite").value = "";
  }
});
el("target-form").addEventListener("submit",event => {
  event.preventDefault();
  if (event.target.reportValidity()) command("цель влажность " + el("target").value);
});
el("vent").addEventListener("click",() => command("проветрить"));
for (const tab of tabs) tab.addEventListener("click",() => navigate(tab.dataset.page));
for (const button of document.querySelectorAll("[data-go]")) button.addEventListener("click",() => navigate(button.dataset.go));
for (const button of controlTabs) button.addEventListener("click",() => {
  controlCategory = button.dataset.control;
  updateControls();
});
for (const button of quickControls) {
  let timer, longPress = false;
  const stop = () => clearTimeout(timer);
  button.addEventListener("pointerdown",event => {
    if (!event.isPrimary || event.button !== 0) return;
    longPress = false;
    timer = setTimeout(() => {
      if (!canControl() || !reachable) return;
      longPress = true;
      controlCategory = button.dataset.toggle;
      updateControls();
      navigate("controls");
    },1500);
  });
  for (const event of ["pointerup","pointercancel","pointerleave"]) button.addEventListener(event,stop);
  button.addEventListener("click",event => {
    if (longPress && event.detail) return;
    const key = button.dataset.toggle;
    const noun = outputs.find(output => output[0] === key)[2];
    command(noun + (button.dataset.active === "true" ? " выкл" : " вкл"));
  });
}
el("show-month").addEventListener("click",() => calendarView(true));
el("show-trials").addEventListener("click",() => calendarView(false));
el("previous-month").addEventListener("click",() => changeMonth(-1));
el("next-month").addEventListener("click",() => changeMonth(1));
el("calendar-today").addEventListener("click",() => {
  calendarDate = boardDate(Date.now() / 1000);
  renderCalendar();
});
el("calendar-notes").addEventListener("click",showNotes);
for (const field of document.querySelectorAll("[data-theme-choice]")) {
  field.addEventListener("change",() => setTheme(field.value));
}
el("layout-choice").addEventListener("change",event => setLayout(event.target.value));
matchMedia("(prefers-color-scheme: dark)").addEventListener("change",() => setTheme(localPreference("chereno-theme")));
window.addEventListener("hashchange",() => switchPage(location.hash.slice(1)));
document.addEventListener("visibilitychange",() => { if (!document.hidden) refresh(); });
setInterval(refresh,4000);
setInterval(renderClock,1000);
renderClock();
setTheme(localPreference("chereno-theme"));
setLayout(localPreference("chereno-layout"));

let assistantToken = "", assistantExpires = 0, assistantJob = null, assistantMessages = [];
const assistantDialog = el("assistant");
const assistantViewport = window.visualViewport;

function resizeAssistant() {
  if (!assistantDialog.open || !assistantViewport || assistantViewport.scale !== 1) return;
  const chat = el("assistant-messages");
  const nearEnd = chat.scrollHeight - chat.clientHeight - chat.scrollTop < 20;
  assistantDialog.style.setProperty("--assistant-height", assistantViewport.height + "px");
  assistantDialog.style.setProperty("--assistant-top", assistantViewport.offsetTop + "px");
  if (nearEnd) chat.scrollTop = chat.scrollHeight;
}

assistantViewport?.addEventListener("resize",resizeAssistant);
assistantViewport?.addEventListener("scroll",resizeAssistant);

function closeAssistantSession() {
  assistantJob?.abort();
  assistantJob = null;
  assistantToken = "";
  assistantExpires = 0;
  assistantMessages = [];
  el("assistant-input").value = "";
  el("assistant-messages").replaceChildren();
  message("assistant-status","");
  if (assistantDialog.open) assistantDialog.close();
  el("assistant-open").hidden = true;
}

async function assistantRequest(path,data,signal,token = "") {
  const result = await fetch(new URL(path,assistantEndpoint),{
    method:data ? "POST" : "GET",signal,
    headers:{...(data ? {"Content-Type":"application/json"} : {}),...(token ? {Authorization:"Bearer " + token} : {})},
    body:data ? JSON.stringify(data) : undefined
  });
  let payload;
  try { payload = await result.json(); } catch (_) { throw new Error("Сервис чата запускается. Попробуйте чуть позже."); }
  if (!result.ok) throw Object.assign(new Error(payload.error || "Сервис чата пока недоступен."),{status:result.status});
  return payload;
}

function showAssistantMessages() {
  const list = el("assistant-messages");
  list.replaceChildren();
  for (const item of assistantMessages) {
    const line = document.createElement("p");
    line.className = item.role === "user" ? "assistant-user" : "assistant-reply";
    const role = document.createElement("strong");
    role.textContent = item.role === "user" ? "Вы" : "GigaChat";
    line.append(role,"\n");
    if (item.role === "user") line.append(item.content);
    else appendAssistantMarkdown(line,item.content);
    list.append(line);
  }
  list.scrollTop = list.scrollHeight;
}

function assistantMath(text) {
  const symbols = {times:"×",cdot:"·",div:"÷",pm:"±",leq:"≤",geq:"≥",approx:"≈",
    neq:"≠",circ:"°",pi:"π",mu:"μ",Delta:"Δ",left:"",right:""};
  const pattern = /(`+[^`\n]*`+)|\$\$([\s\S]+?)\$\$|\\\(([\s\S]+?)\\\)|\\\[([\s\S]+?)\\\]|\$([^$\n]+)\$/g;
  return text.replace(pattern,(original,code,block,inline,display,dollar) => {
    if (code || (dollar && !/[\\^_+=*/<>]/.test(dollar))) return original;
    const expression = block ?? inline ?? display ?? dollar;
    const readable = expression.trim()
      .replace(/\\(?:text|mathrm|operatorname)\s*\{([^{}]+)\}/g,"$1")
      .replace(/\\(?:[dt]?frac)\s*\{([^{}]+)\}\s*\{([^{}]+)\}/g,"($1)/($2)")
      .replace(/\\sqrt\s*\{([^{}]+)\}/g,"√($1)")
      .replace(/\\([A-Za-z]+)\b/g,(literal,name) => Object.hasOwn(symbols,name) ? symbols[name] : literal)
      .replace(/\^°/g,"°")
      .replace(/([_^])(?:\{([0-9+\-=()]+)\}|([0-9+\-]))/g,(_,position,group,digit) => {
        const chars = position === "^" ? "⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁼⁽⁾" : "₀₁₂₃₄₅₆₇₈₉₊₋₌₍₎";
        return Array.from(group ?? digit,c => chars["0123456789+-=()".indexOf(c)]).join("");
      })
      .replace(/\\[,;:! ]/g," ").replace(/\\%/g,"%").replace(/\s*([×·÷])\s*/g," $1 ");
    return readable.includes("\\") ? original : readable;
  });
}

function appendAssistantMarkdown(target,text) {
  const spans = /(\*\*|__)(.+?)\1|(\*|_)([^*_]+)\3|`([^`\n]+)`/g;
  for (const [index,raw] of assistantMath(text).split("\n").entries()) {
    if (index) target.append("\n");
    const heading = /^#{1,6}\s+(.+)$/.exec(raw);
    const line = (heading?.[1] || raw).replace(/^\s*[-+*]\s+/,"• ");
    const parent = heading ? target.appendChild(document.createElement("strong")) : target;
    let cursor = 0;
    for (const match of line.matchAll(spans)) {
      parent.append(line.slice(cursor,match.index));
      const span = document.createElement(match[1] ? "strong" : match[3] ? "em" : "code");
      span.textContent = match[2] ?? match[4] ?? match[5];
      parent.append(span);
      cursor = match.index + match[0].length;
    }
    parent.append(line.slice(cursor));
  }
}

function assistantContext() {
  const data = snapshot;
  if (!data) return {};
  const history = historySource;
  const readings = history?.rows.filter(row => row.time >= history.begin && row.time < history.end) || [];
  const iso = second => new Date(second * 1000).toISOString();
  return {
    installation:{dimensions_cm:[50,45,40],volume_l:90,
      sensors:"AHT20 — температура и влажность внутри, DHT11 — температура и влажность в комнате, BMP280 — давление, аналоговый датчик — влажность субстрата."},
    current:{
      measured_at:stateReceivedAt,stale:!reachable,board_clock:data.timeOk ? data.clock : null,
      chamber_humidity_percent:data.air?.h,chamber_temperature_c:data.air?.t,
      room_temperature_c:data.room?.t,room_humidity_percent:data.room?.h,
      soil_percent:data.soil?.ok ? data.soil.pct : null,pressure_hpa:data.pressure?.hpa,
      humidity_target_percent:data.targetRh
    },
    history:history ? {
      from:iso(history.begin),to_exclusive:iso(history.end),warning:history.warning,
      columns:["timestamp","air_humidity_percent","chamber_temperature_c","soil_percent"],
      samples:readings.filter((_,index) => index % Math.max(1,Math.ceil(readings.length / 24)) === 0)
        .map(row => [iso(row.time),row.fields[2],row.fields[3],row.fields[4]])
    } : null,
    experiments:trials.map(trial => ({
      number:trial.i,name:trial.name,start:trialDay(trial.start) || trial.start,
      plant:trialProtocols[trialPlant(trial)]?.label,
      observations:(trial.notes || []).map(note => ({day:trialDay(note.day) || note.day,text:note.text}))
    }))
  };
}

function assistantPayload(input) {
  const messages = assistantMessages.slice(-8).map(item => ({...item,content:item.content.slice(0,4800)}));
  messages.push(input);
  const payload = {messages,context:assistantContext()};
  const encoder = new TextEncoder();
  while (messages.length > 1 && encoder.encode(JSON.stringify(payload)).length > 23000) messages.splice(0,2);
  return payload;
}

el("assistant-open").addEventListener("click",() => {
  assistantDialog.showModal();
  resizeAssistant();
  assistantRequest("/health",null,AbortSignal.timeout(75000)).catch(() => {});
});
el("assistant-close").addEventListener("click",() => assistantDialog.close());
el("assistant-reset").addEventListener("click",() => {
  assistantJob?.abort();
  assistantMessages = [];
  showAssistantMessages();
  message("assistant-status","");
});
el("assistant-form").addEventListener("submit",async event => {
  event.preventDefault();
  if (assistantJob || !snapshot || !activeInvitation || !assistantEndpoint) return;
  const field = el("assistant-input");
  const content = field.value.trim();
  if (!content) return;
  const job = new AbortController();
  assistantJob = job;
  const signal = AbortSignal.any([job.signal,AbortSignal.timeout(85000)]);
  message("assistant-status","Соединение с GigaChat…");
  try {
    for (let attempt = 0; ; attempt++) {
      if (!assistantToken || Date.now() > assistantExpires) {
        await assistantRequest("/health",null,signal);
        const session = await remote.verifyWithActiveClient(client =>
          assistantRequest("/session",{invitation:activeInvitation,client},
            AbortSignal.any([signal,AbortSignal.timeout(15000)])));
        if (signal.aborted) return;
        assistantToken = session.token;
        assistantExpires = Date.now() + session.expiresIn - 2000;
      }
      const input = {role:"user",content};
      try {
        const result = await assistantRequest("/chat",assistantPayload(input),signal,assistantToken);
        if (signal.aborted) return;
        if (typeof result.answer !== "string") throw new Error("Ответ GigaChat не получен.");
        assistantMessages.push(input,{role:"assistant",content:result.answer});
        showAssistantMessages();
        if (field.value.trim() === content) field.value = "";
        message("assistant-status","");
        break;
      } catch (error) {
        if (error.status !== 401 || attempt) throw error;
        assistantToken = "";
      }
    }
  } catch (error) {
    if (!job.signal.aborted) message("assistant-status",error.message || "GigaChat временно недоступен.",true);
  } finally {
    if (assistantJob === job) assistantJob = null;
  }
});

const savedInThisTab = readAccess("sessionStorage");
if (savedInThisTab && !readAccess("localStorage")) saveKey(savedInThisTab);
updateSavedAccess();
connectWithSavedAccess();
