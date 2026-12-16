/**
 * Типовые на столе — тот же каталог, что в Связях. JSON рядом с разметкой, диск не пишем.
 * Telegram на контроллере нет. leak_notify не заливаем, пока стол не пишет то же правило, что сервис.
 * vent_vav_zone / vent_vav_fan — не vent_diy_vav (реле). «Я дома» — scene_come_home.
 */
import { isDeskDeviceKey, patchDeskDocument, readDeskDocument, withShelfChannelCards } from "./runtime-desk-marking.mjs";
import { DESK_ASTRO_IDS } from "./runtime-desk-pour-astro.mjs";
import { DESK_CRON_IDS } from "./runtime-desk-pour-cron.mjs";
import { exclusiveDeskCards, isLoadControl } from "./runtime-desk-rules-marks.mjs";
import { DESK_OCCUPANCY_IDS } from "./runtime-desk-pour-occupancy.mjs";

function isPourLoad(controlId) {
  const c = String(controlId ?? "").trim();
  if (/^(On|Off|Toggle) K\d+$/i.test(c)) return false;
  if (/^Input /i.test(c)) return false;
  if (/^player$/i.test(c)) return true;
  return isLoadControl(c);
}

const VALVE_POLARITY = {
  key: "polarity",
  kind: "select",
  label: "Клапан / реле",
  def: "nc",
  options: [
    { v: "nc", t: "NC: без питания закрыт · ON греет (реле, SSR, электропол)" },
    { v: "no", t: "NO: без питания открыт · ON закрывает (греет при OFF)" },
  ],
};

const ELECTRIC_FLOOR_POLARITY = {
  key: "polarity",
  kind: "select",
  label: "Реле пола",
  def: "nc",
  options: [
    { v: "nc", t: "ON = греет (обычный SSR / реле)" },
    { v: "no", t: "Инверсия: ON = стоп" },
  ],
};

const RADIATOR_SERVO_POLARITY = {
  key: "polarity",
  kind: "select",
  label: "Серво 24 В",
  def: "nc",
  options: [
    { v: "nc", t: "NC: ON подаёт 24 В · серво открывает · греет" },
    { v: "no", t: "NO: ON снимает 24 В · греет при OFF" },
  ],
};

const HA_LABEL_FIELD = {
  key: "label",
  kind: "text",
  label: "Подпись в HA",
  def: "",
};

const PRESS_FIELD = {
  key: "press",
  kind: "select",
  label: "Нажатие",
  def: "single",
  options: [
    { v: "single", t: "Одиночное" },
    { v: "double", t: "Двойное" },
    { v: "long", t: "Долгое" },
    { v: "shortlong", t: "Короткое и долгое" },
  ],
};

const L = (id, cat, title, summary, extra = {}) => ({ id, cat, title, summary, multi: false, ...extra });
const M = (id, cat, title, summary, extra = {}) => L(id, cat, title, summary, { multi: true, ...extra });
const C = (id, cat, title, summary, extra = {}) => M(id, cat, title, summary, { needTrig: false, ...extra });

/** L1 витрина «Свет» — как Home на Vercel; остальное — «Ещё». */
export const DESK_L1_LIGHT_IDS = [
  "light_button_toggle",
  "light_dim_hold_mcm",
  "light_cct_hold",
  "light_all_off",
  "master_power_off_restore",
  "light_motion",
  "light_night_path",
  "stair_light_motion",
  "light_reed_on",
];

export const DESK_SOLUTION_CARDS = [
  M("light_button_toggle", "Свет", "Свет кнопкой — переключить", "Кнопка управляет выбранным светом (режим ниже).", {
    loadKind: "light",
    fields: [
      PRESS_FIELD,
      {
        key: "mode",
        kind: "select",
        label: "Режим кнопки",
        def: "toggle",
        options: [
          { v: "toggle", t: "Синхронный вкл ↔ выкл" },
          { v: "off", t: "Только выкл" },
          { v: "on", t: "Только вкл" },
        ],
      },
    ],
  }),
  M("light_dim_hold_mcm", "Свет", "Диммирование", "Удержание → ярче, короткое+удержание → темнее. LED: Auto-Change. DALI-группа: шаг 4% в /flos (DAPC). Отпустили → стоп.", {
    loadKind: "light",
  }),
  M("light_cct_hold", "Свет", "DALI: температура удержанием", "Удержание → теплее (mirek↑), короткое+удержание → холоднее. DT8 группа. Отпустили → стоп.", {
    loadKind: "light",
  }),
  M("custom_control_task", "Общее", "Иная задача", "Если нажали → записать значение на выбранные нагрузки.", {
    fields: [{ key: "val", label: "Значение на нагрузку", unit: "", def: 1 }],
  }),
  M("light_all_off", "Свет", "Мастер выключатель", "Долгое → OFF выбранных линий. Галка: двойное нажатие вернёт как было.", {
    loadKind: "light",
    fields: [{ key: "restoreDouble", kind: "check", label: "Двойное нажатие — вернуть как было", def: 0 }],
  }),
  M("master_power_off_restore", "Свет", "Мастер OFF + восстановление", "Короткое: снимок уровней и OFF. Ещё раз — вернуть как было.", {
    loadKind: "light",
  }),
  M("light_scene_on", "Сцены", "Сцена: включить несколько", "Галка = задать %; без галки = не трогаем линию.", {
    loadKind: "light",
    perLoadLevel: true,
    fields: [{ key: "level", label: "Уровень по умолчанию", unit: "%", def: 100 }],
  }),
  M("light_motion", "Свет", "Свет по движению", "Датчик (в т.ч. 220 В на WBIO-DI-HVD-16): фаза есть — свет; пропала — гасит. Пауза стола сверх таймера датчика.", {
    loadKind: "light",
    fields: [
      { key: "level", label: "Яркость", unit: "%", def: 100 },
      { key: "offDelay", label: "Доп. пауза", unit: "сек · 0=как датчик", def: 0 },
    ],
  }),
  M("light_night_path", "Свет", "Ночной путь", "Датчик движения → мягкий свет; ушло — гасит по таймеру (не кнопка у кровати).", {
    loadKind: "light",
    fields: [
      { key: "level", label: "Яркость", unit: "%", def: 15 },
      { key: "offDelay", label: "Гасить через", unit: "сек · 0=сразу", def: 45 },
    ],
  }),
  M("stair_light_motion", "Свет", "Подсветка лестницы", "Датчик движения → зоны лестницы; ушло — гасит по таймеру.", {
    loadKind: "light",
    fields: [
      { key: "level", label: "Яркость", unit: "%", def: 100 },
      { key: "offDelay", label: "Гасить через", unit: "сек · 0=сразу", def: 60 },
    ],
  }),
  M("light_reed_on", "Свет", "Свет по двери", "Геркон замкнулся (дверь) → свет; разомкнулся — гасит. Днём и ночью своя яркость (часы контроллера).", {
    loadKind: "light",
    fields: [
      { key: "level", label: "Днём", unit: "%", def: 100 },
      { key: "nightLevel", label: "Ночью", unit: "%", def: 20 },
      { key: "dayFrom", label: "День с", unit: "ч", def: 9 },
      { key: "nightFrom", label: "Ночь с", unit: "ч", def: 21 },
      { key: "offDelay", label: "Гасить через", unit: "сек · 0=сразу", def: 0 },
    ],
  }),
  M("socket_button_toggle", "Розетки", "Розетка кнопкой", "Если нажали → выбранные розетки.", {
    loadKind: "socket",
    fields: [
      PRESS_FIELD,
      {
        key: "mode",
        kind: "select",
        label: "Режим кнопки",
        def: "toggle",
        options: [
          { v: "toggle", t: "Синхронный вкл ↔ выкл" },
          { v: "off", t: "Только выкл" },
          { v: "on", t: "Только вкл" },
        ],
      },
    ],
  }),
  C("cron_presence_on", "Свет", "Имитация присутствия", "В указанное время включает свет (как будто дома). Время — часы контроллера.", {
    loadKind: "light",
    fields: [
      { key: "hh", label: "Час", unit: "0–23", def: 19 },
      { key: "mm", label: "Минута", unit: "0–59", def: 30 },
      { key: "level", label: "Яркость", unit: "%", def: 80 },
    ],
  }),
  C("cron_all_off", "Свет", "Ночью — всё OFF", "В указанное время гасит выбранный свет. Время — часы контроллера.", {
    loadKind: "light",
    fields: [
      { key: "hh", label: "Час", unit: "0–23", def: 23 },
      { key: "mm", label: "Минута", unit: "0–59", def: 0 },
    ],
  }),
  C("outdoor_dusk_on", "Свет", "Улица: сумерки ON", "В указанное время включает уличный свет (фиксированный час, не астрономия).", {
    loadKind: "light",
    fields: [
      { key: "hh", label: "Час", unit: "0–23", def: 20 },
      { key: "mm", label: "Минута", unit: "0–59", def: 0 },
      { key: "level", label: "Яркость", unit: "%", def: 100 },
    ],
  }),
  C("outdoor_dawn_off", "Свет", "Улица: рассвет OFF", "В указанное время гасит уличный свет.", {
    loadKind: "light",
    fields: [
      { key: "hh", label: "Час", unit: "0–23", def: 7 },
      { key: "mm", label: "Минута", unit: "0–59", def: 0 },
    ],
  }),
  C("anti_ice_cron_on", "Общее", "Антилёд: включить", "В указанное время включает греющий кабель / антиобледенение.", {
    fields: [
      { key: "hh", label: "Час", unit: "0–23", def: 22 },
      { key: "mm", label: "Минута", unit: "0–59", def: 0 },
    ],
  }),
  C("anti_ice_cron_off", "Общее", "Антилёд: выключить", "В указанное время выключает греющий кабель.", {
    fields: [
      { key: "hh", label: "Час", unit: "0–23", def: 8 },
      { key: "mm", label: "Минута", unit: "0–59", def: 0 },
    ],
  }),
  M("ac_cool_comfort", "Климат", "Кондиционер по температуре", "Гистерезис → команда ON/OFF на ИК/Modbus-контроль кондея (не разрыв питания блока).", {
    loadKind: "ac",
    fields: [
      { key: "on", label: "Включать выше", unit: "°C", def: 25 },
      { key: "off", label: "Выключать ниже", unit: "°C", def: 24 },
      { key: "minOn", label: "Мин. работа", unit: "сек", def: 180 },
      { key: "minOff", label: "Мин. пауза", unit: "сек", def: 180 },
    ],
  }),
  M("ac_window_off", "Климат", "Окно открыто — стоп кондея", "Если окно открыто → кондей OFF. Сам обратно не включает.", {
    loadKind: "ac",
  }),
  M("thermostat_simple_vd", "Климат", "Термостат на щите", "Желаемая ± гистерезис: вкл при thr−h, выкл при thr+h. Реле/SSR + NC/NO.", {
    loadKind: "heat",
    fields: [
      HA_LABEL_FIELD,
      { key: "thr", label: "Желаемая температура", unit: "°C", def: 25 },
      { key: "hyst", label: "Гистерезис ±", unit: "°C", def: 1 },
      VALVE_POLARITY,
      { key: "minOn", label: "Мин. работа", unit: "сек", def: 60 },
      { key: "minOff", label: "Мин. пауза", unit: "сек", def: 60 },
      { key: "staleSec", label: "Нет данных — стоп через", unit: "сек", def: 900 },
    ],
  }),
  M("radiator_comfort", "Климат", "Радиатор / серво 24 В", "MSW или 1-Wire температура комнаты → реле 24 В на серво. NC: ON = 24 В = греет.", {
    loadKind: "heat",
    fields: [
      HA_LABEL_FIELD,
      { key: "thr", label: "Желаемая температура", unit: "°C", def: 22 },
      { key: "hyst", label: "Гистерезис ±", unit: "°C", def: 1 },
      RADIATOR_SERVO_POLARITY,
      { key: "minOn", label: "Мин. работа", unit: "сек", def: 120 },
      { key: "minOff", label: "Мин. пауза", unit: "сек", def: 120 },
      { key: "staleSec", label: "Нет данных — стоп через", unit: "сек", def: 900 },
    ],
  }),
  C("rollers_evening", "Шторы", "Роллеты: вечер", "В указанное время закрывает роллеты / шторы.", {
    loadKind: "curtain",
    fields: [
      { key: "hh", label: "Час", unit: "0–23", def: 21 },
      { key: "mm", label: "Минута", unit: "0–59", def: 0 },
    ],
  }),
  M("curtain_button_toggle", "Шторы", "Шторы: открыть / закрыть", "Двойное нажатие открывает фазные шторы, следующее двойное — закрывает.", {
    loadKind: "curtain",
    fields: [{ ...PRESS_FIELD, def: "double" }],
  }),
  M("curtain_button_open", "Шторы", "Шторы: открыть кнопкой", "Если нажали → выбранные шторы / роллеты открываются.", { loadKind: "curtain" }),
  M("curtain_button_close", "Шторы", "Шторы: закрыть кнопкой", "Если нажали → выбранные шторы закрываются.", { loadKind: "curtain" }),
  M("curtain_button_stop", "Шторы", "Шторы: стоп кнопкой", "Если нажали → выбранные приводы стоп.", { loadKind: "curtain" }),
  M("gate_button_open", "Общее", "Ворота: открыть кнопкой", "Если нажали → выбранные ворота / калитки открываются.", { loadKind: "gate" }),
  M("gate_button_close", "Общее", "Ворота: закрыть кнопкой", "Если нажали → выбранные ворота закрываются.", { loadKind: "gate" }),
  M("gate_button_stop", "Общее", "Ворота: стоп кнопкой", "Если нажали → выбранные приводы ворот стоп.", { loadKind: "gate" }),
  C("curtain_dusk_close", "Шторы", "Шторы: вечер — закрыть", "В указанное время закрывает шторы.", {
    loadKind: "curtain",
    fields: [
      { key: "hh", label: "Час", unit: "0–23", def: 21 },
      { key: "mm", label: "Минута", unit: "0–59", def: 0 },
    ],
  }),
  C("curtain_dawn_open", "Шторы", "Шторы: утро — открыть", "В указанное время открывает шторы.", {
    loadKind: "curtain",
    fields: [
      { key: "hh", label: "Час", unit: "0–23", def: 8 },
      { key: "mm", label: "Минута", unit: "0–59", def: 0 },
    ],
  }),
  M("vent_humidity", "Климат", "Вытяжка по влажности", "Гистерезис по влажности → вытяжка.", {
    loadKind: "exhaust",
    fields: [
      { key: "on", label: "Включать при влажности выше", unit: "%", def: 70 },
      { key: "off", label: "Выключать при влажности ниже", unit: "%", def: 65 },
      { key: "minOn", label: "Мин. работа", unit: "сек", def: 180 },
      { key: "minOff", label: "Мин. пауза", unit: "сек", def: 180 },
    ],
  }),
  M("vent_humidity_motion", "Климат", "Вытяжка: влажность и движение", "Влажность ИЛИ движение → вытяжка. После ухода людей — ещё hold по движению; влажность гасит по своему гистерезису.", {
    loadKind: "exhaust",
    needAux: true,
    auxLabel: "Движение",
    fields: [
      { key: "on", label: "Включать при влажности выше", unit: "%", def: 70 },
      { key: "off", label: "Выключать при влажности ниже", unit: "%", def: 65 },
      { key: "motionHold", label: "После движения держать ещё", unit: "сек", def: 300 },
      { key: "minOn", label: "Мин. работа", unit: "сек", def: 180 },
      { key: "minOff", label: "Мин. пауза", unit: "сек", def: 180 },
    ],
  }),
  M("vent_co2", "Климат", "Вентиляция по CO₂ (реле)", "Гистерезис CO₂ → реле приточки ON/OFF (не VAV).", {
    loadKind: "supply",
    fields: [
      { key: "on", label: "Включать при CO₂ выше", unit: "ppm", def: 1000 },
      { key: "off", label: "Выключать при CO₂ ниже", unit: "ppm", def: 800 },
      { key: "minOn", label: "Мин. работа", unit: "сек", def: 180 },
      { key: "minOff", label: "Мин. пауза", unit: "сек", def: 180 },
    ],
  }),
  M("vent_diy_vav", "Климат", "Приточка реле (ON/OFF)", "Если душно → выбранные реле ON; чисто — OFF. Для настоящей VAV — карточки зоны/вентилятора.", {
    loadKind: "supply",
    fields: [
      { key: "on", label: "Включать при CO₂ выше", unit: "ppm", def: 1000 },
      { key: "off", label: "Выключать при CO₂ ниже", unit: "ppm", def: 800 },
      { key: "minOn", label: "Мин. работа", unit: "сек", def: 180 },
      { key: "minOff", label: "Мин. пауза", unit: "сек", def: 180 },
    ],
  }),
  L("vent_vav_zone", "Климат", "Зона VAV (комната)", "CO₂ комнаты → заслонка 0–10 В. Пока не льём на 1 ГБ: setInterval в rules.", {
    pour: false,
    loadKind: "damper",
    fields: [
      {
        key: "system",
        kind: "select",
        label: "Система вентиляции",
        def: "pu1",
        options: [
          { v: "pu1", t: "Приточка 1 (ПУ-1)" },
          { v: "pu2", t: "Приточка 2 (ПУ-2)" },
          { v: "pu3", t: "Приточка 3 (ПУ-3)" },
        ],
      },
      { key: "xmin", label: "Чистый воздух (CO₂)", unit: "ppm", def: 600 },
      { key: "xmax", label: "Душно (CO₂)", unit: "ppm", def: 1100 },
      { key: "ymin", label: "Мин. открытие заслонки", unit: "%", def: 10 },
      { key: "ymax", label: "Макс. открытие заслонки", unit: "%", def: 100 },
    ],
  }),
  L("vent_vav_fan", "Климат", "Вентилятор VAV (Max-Selector)", "Скорость = max(зон этой системы). Пока не льём на 1 ГБ: setInterval в rules.", {
    pour: false,
    needTrig: false,
    noTrigHint: "Зоны",
    noTrigNote: "Скорость берётся из зон VAV с той же системой. Выберите AO вентилятора этой приточки.",
    loadKind: "fan",
    fields: [
      {
        key: "system",
        kind: "select",
        label: "Система вентиляции",
        def: "pu1",
        options: [
          { v: "pu1", t: "Приточка 1 (ПУ-1)" },
          { v: "pu2", t: "Приточка 2 (ПУ-2)" },
          { v: "pu3", t: "Приточка 3 (ПУ-3)" },
        ],
      },
      { key: "ymin", label: "Мин. скорость (когда есть спрос)", unit: "%", def: 10 },
      { key: "stopBelow", label: "Покой: если max зон ≤", unit: "%", def: 10 },
      { key: "restDelay", label: "Покой: ждать перед стопом", unit: "сек", def: 180 },
    ],
  }),
  M("humidifier_low", "Климат", "Увлажнитель в диапазоне", "Если сухо → увлажнитель ON; влажно — OFF.", {
    loadKind: "humid",
    fields: [
      { key: "lo", label: "Включать при влажности ниже", unit: "%", def: 40 },
      { key: "hi", label: "Выключать при влажности выше", unit: "%", def: 55 },
      { key: "minOn", label: "Мин. работа", unit: "сек", def: 180 },
      { key: "minOff", label: "Мин. пауза", unit: "сек", def: 180 },
    ],
  }),
  M("warm_floor_comfort", "Климат", "Тёплый пол: комфорт", "Вкл при thr−h, выкл при thr+h. Нет данных > stale → OFF.", {
    loadKind: "floor",
    fields: [
      HA_LABEL_FIELD,
      { key: "thr", label: "Желаемая температура", unit: "°C", def: 22 },
      { key: "hyst", label: "Гистерезис ±", unit: "°C", def: 1 },
      { key: "minOn", label: "Мин. работа", unit: "сек", def: 120 },
      { key: "minOff", label: "Мин. пауза", unit: "сек", def: 120 },
      VALVE_POLARITY,
      { key: "staleSec", label: "Нет данных — стоп через", unit: "сек", def: 900 },
    ],
  }),
  M("warm_floor_electric_comfort", "Климат", "Тёплый пол электрический", "Датчик: MSW или 1-Wire. Если «нагрев» ON и t < уставки — греет. Лето: выключи «нагрев». Нет данных → OFF.", {
    loadKind: "floor",
    fields: [
      HA_LABEL_FIELD,
      { key: "thr", label: "Желаемая температура", unit: "°C", def: 22 },
      { key: "hyst", label: "Гистерезис ±", unit: "°C", def: 1 },
      { key: "minOn", label: "Мин. работа", unit: "сек", def: 120 },
      { key: "minOff", label: "Мин. пауза", unit: "сек", def: 120 },
      ELECTRIC_FLOOR_POLARITY,
      { key: "staleSec", label: "Нет данных — стоп через", unit: "сек", def: 900 },
    ],
  }),
  M("warm_floor_water_comfort", "Климат", "Тёплый пол водяной", "Вкл при thr−h, выкл при thr+h. NC/NO на коллекторе. Нет данных → OFF.", {
    loadKind: "floor",
    fields: [
      HA_LABEL_FIELD,
      { key: "thr", label: "Желаемая температура", unit: "°C", def: 22 },
      { key: "hyst", label: "Гистерезис ±", unit: "°C", def: 1 },
      { key: "minOn", label: "Мин. работа", unit: "сек", def: 120 },
      { key: "minOff", label: "Мин. пауза", unit: "сек", def: 120 },
      VALVE_POLARITY,
      { key: "staleSec", label: "Нет данных — стоп через", unit: "сек", def: 900 },
    ],
  }),
  M("audio_stop", "Аудио", "Ecler: стоп", "Клавиша → Stop на выбранных PLAYER ZERO. Не рвёт AirPlay / Music Assistant.", {
    loadKind: "audio",
    fields: [PRESS_FIELD],
  }),
  M("audio_volume_hold", "Аудио", "Ecler: громкость удержанием", "Удержание → громче (+1 дБ). Короткое+удержание → тише. Отпустили → стоп. Как диммер света.", {
    loadKind: "audio",
  }),
  M("audio_volume", "Аудио", "Ecler: громкость", "Клавиша → громкость зоны в %.", {
    loadKind: "audio",
    fields: [
      PRESS_FIELD,
      { key: "volume", label: "Громкость", unit: "%", def: 40 },
    ],
  }),
  M("audio_preset", "Аудио", "Ecler: пресет", "Клавиша → PLAYER ZERO открывает пресет 1–20 (TCP 2003). Не для Яндекса из Music Assistant.", {
    loadKind: "audio",
    fields: [
      PRESS_FIELD,
      { key: "preset", label: "Пресет", unit: "1–20", def: 1 },
    ],
  }),
  M("audio_toggle", "Аудио", "Ecler: вкл/выкл (пресет)", "Не для показа: открывает пресет Zero (часто dlna://) и сбивает AirPlay. Стоп и громкость — соседние карточки.", {
    loadKind: "audio",
    fields: [
      { ...PRESS_FIELD, def: "double" },
      { key: "preset", label: "Пресет (локальный Zero)", unit: "1–20", def: 1 },
    ],
  }),
  M("weather_climate_link", "Климат", "Погода → климат", "Если на улице жарко → можно охлаждение / вентиляцию.", {
    loadKind: "climate",
    fields: [
      { key: "on", label: "Включать при улице выше", unit: "°C", def: 24 },
      { key: "off", label: "Выключать при улице ниже", unit: "°C", def: 23 },
      { key: "minOn", label: "Мин. работа", unit: "сек", def: 180 },
      { key: "minOff", label: "Мин. пауза", unit: "сек", def: 180 },
    ],
  }),
  M("leak_close_valves", "Охрана", "Протечка — закрыть краны", "Если протечка → закрыть краны. Только линии с именем «кран/клапан».", { loadKind: "valve" }),
  M("lock_button_set", "Охрана", "Замок кнопкой", "Если нажали → команда на выбранные замки.", { loadKind: "lock" }),
  M("siren_motion", "Охрана", "Сирена по движению", "Если движение → выбранные сирены / тревога.", { loadKind: "siren" }),
  C("scene_astro_on", "Сцены", "Свет по закату", "Включает за 15 мин до заката, гасит через 15 мин после восхода. Часы — щит. Можно отдельно погасить часть линий в 00:00 (или другой час).", {
    loadKind: "light",
    perLoadLevel: true,
    nightLoads: true,
    fields: [
      {
        key: "event",
        kind: "select",
        label: "Событие",
        def: "sunset",
        options: [
          { v: "sunset", t: "Закат / восход (край солнца)" },
          { v: "dusk", t: "Сумерки / рассвет (−6°)" },
        ],
      },
      { key: "offsetOn", label: "До заката", unit: "мин (− раньше)", def: -15 },
      { key: "offsetOff", label: "После восхода", unit: "мин (+ позже)", def: 15 },
      {
        key: "nightOff",
        kind: "select",
        label: "Ещё гасить по часам",
        def: "none",
        options: [
          { v: "none", t: "Нет" },
          { v: "all", t: "Все линии карточки" },
          { v: "some", t: "Только указанные ниже" },
        ],
      },
      { key: "nightHh", label: "Час гашения", unit: "0–23", def: 0 },
      { key: "nightMm", label: "Минута гашения", unit: "0–59", def: 0 },
      { key: "lat", label: "Широта", unit: "°", def: 55.75 },
      { key: "lon", label: "Долгота", unit: "°", def: 37.62 },
      { key: "level", label: "Яркость", unit: "%", def: 100 },
    ],
  }),
  M("scene_away", "Сцены", "Не дома", "Галка + 0% = погасить; без галки = не трогаем (например спальню).", {
    loadKind: "light",
    perLoadLevel: true,
    fields: [{ key: "level", label: "Уровень по умолчанию", unit: "%", def: 0 }],
  }),
  M("scene_vacation", "Сцены", "В отпуске", "Галка + 0% = погасить; без галки = не трогаем.", {
    loadKind: "light",
    perLoadLevel: true,
    fields: [{ key: "level", label: "Уровень по умолчанию", unit: "%", def: 0 }],
  }),
  M("scene_come_home", "Сцены", "Я дома", "Галка = задать %; без галки = не трогаем.", {
    loadKind: "light",
    perLoadLevel: true,
    fields: [{ key: "level", label: "Уровень по умолчанию", unit: "%", def: 100 }],
  }),
  M("scene_morning", "Сцены", "Утро", "Галка = задать % (дефолт 80); без галки = не трогаем.", {
    loadKind: "light",
    perLoadLevel: true,
    fields: [{ key: "level", label: "Уровень по умолчанию", unit: "%", def: 80 }],
  }),
  M("scene_day", "Сцены", "День", "Галка + 0% = погасить; без галки = не трогаем (шторы — отдельно).", {
    loadKind: "light",
    perLoadLevel: true,
    fields: [{ key: "level", label: "Уровень по умолчанию", unit: "%", def: 0 }],
  }),
  M("scene_evening", "Сцены", "Вечер", "Галка = задать % (дефолт 60); без галки = не трогаем.", {
    loadKind: "light",
    perLoadLevel: true,
    fields: [{ key: "level", label: "Уровень по умолчанию", unit: "%", def: 60 }],
  }),
  M("scene_good_night", "Сцены", "Спокойной ночи", "Галка + 0% = погасить; без галки = не трогаем.", {
    loadKind: "light",
    perLoadLevel: true,
    fields: [{ key: "level", label: "Уровень по умолчанию", unit: "%", def: 0 }],
  }),
  M("scene_kids_night", "Сцены", "Детский сон", "Галка = задать % (дефолт 5); без галки = не трогаем.", {
    loadKind: "light",
    perLoadLevel: true,
    fields: [{ key: "level", label: "Уровень по умолчанию", unit: "%", def: 5 }],
  }),
  M("scene_cinema", "Сцены", "Кино", "Галка = свой % (люстра 0, бра 15…); без галки = не трогаем.", {
    loadKind: "light",
    perLoadLevel: true,
    fields: [{ key: "level", label: "Уровень по умолчанию", unit: "%", def: 15 }],
  }),
  M("scene_dinner", "Сцены", "Ужин", "Галка = задать % (дефолт 40); без галки = не трогаем.", {
    loadKind: "light",
    perLoadLevel: true,
    fields: [{ key: "level", label: "Уровень по умолчанию", unit: "%", def: 40 }],
  }),
  M("scene_guests", "Сцены", "Гости", "Галка = свой %; без галки = не трогаем (спальня спит).", {
    loadKind: "light",
    perLoadLevel: true,
    fields: [{ key: "level", label: "Уровень по умолчанию", unit: "%", def: 100 }],
  }),
  M("scene_work", "Сцены", "Работа", "Галка = задать %; без галки = не трогаем.", {
    loadKind: "light",
    perLoadLevel: true,
    fields: [{ key: "level", label: "Уровень по умолчанию", unit: "%", def: 100 }],
  }),
  M("scene_relax", "Сцены", "Отдых", "Галка = задать % (дефолт 25); без галки = не трогаем.", {
    loadKind: "light",
    perLoadLevel: true,
    fields: [{ key: "level", label: "Уровень по умолчанию", unit: "%", def: 25 }],
  }),
];

/** Витрина L1: только то, что реально льётся в wb-rules. */
export function deskSolutionCatalog() {
  return DESK_SOLUTION_CARDS.filter((c) => c.pour !== false).map((c) => ({
    ...c,
    continuous: DESK_CONTINUOUS_CARD_IDS.has(c.id),
    cron: DESK_CRON_IDS.has(c.id) || DESK_ASTRO_IDS.has(c.id),
  }));
}

/** Названия типовых, которые уже держат этот выход. Жесты-чипы тут не прячут движение и климат. */
export function deskTitlesOnLoad(solutions, deviceTopicKey, controlId) {
  const titles = [];
  for (const sol of solutions || []) {
    const hit = (sol?.targets || []).some(
      (t) => t && t.deviceTopicKey === deviceTopicKey && t.controlId === controlId,
    );
    if (!hit) continue;
    const card = DESK_SOLUTION_CARDS.find((c) => c.id === sol.solutionId);
    const title = card?.title || sol.title || sol.solutionId;
    if (title && !titles.includes(title)) titles.push(title);
  }
  return titles;
}

function contactOf(raw, { withLevel = false } = {}) {
  const deviceTopicKey = String(raw?.deviceTopicKey ?? "").trim();
  const controlId = String(raw?.controlId ?? "").trim();
  if (!isDeskDeviceKey(deviceTopicKey)) return null;
  if (!controlId || controlId.length > 64) return null;
  const row = { deviceTopicKey, controlId };
  if (withLevel) {
    const n = Number(raw?.level);
    if (Number.isFinite(n)) row.level = Math.max(0, Math.min(100, Math.round(n)));
  }
  return row;
}

export function listDeskSolutions() {
  return readDeskDocument().solutions.map((s) => {
    if (s?.solutionId !== "scene_home") return s;
    return { ...s, solutionId: "scene_come_home" };
  });
}

/** Правила, которые сами продолжают писать в выход. Два таких на один канал дерутся. */
export const DESK_CONTINUOUS_CARD_IDS = new Set([
  "light_motion",
  "light_night_path",
  "stair_light_motion",
  "light_reed_on",
  "ac_cool_comfort",
  "ac_window_off",
  "thermostat_simple_vd",
  "radiator_comfort",
  "warm_floor_comfort",
  "warm_floor_electric_comfort",
  "warm_floor_water_comfort",
  "humidifier_low",
  "weather_climate_link",
  "vent_humidity",
  "vent_humidity_motion",
  "vent_co2",
  "vent_diy_vav",
  "vent_vav_zone",
  "vent_vav_fan",
]);

const LATCHING_CARDS = new Set([
  "light_button_toggle",
  "light_dim_hold_mcm",
  "light_cct_hold",
  "audio_toggle",
  "audio_volume_hold",
  "socket_button_toggle",
  "curtain_button_toggle",
  "curtain_button_open",
  "curtain_button_close",
  "curtain_button_stop",
]);

/** Две одинаковые карточки с одной клавиши на один выход гоняются.
 *  Другая клавиша на ту же линию — проходной выключатель, её пишем.
 */
function solPress(s) {
  return String(s?.params?.press || "single").toLowerCase();
}

function latchClash(solutions, id, solutionId, targets, trigger, press) {
  if (!LATCHING_CARDS.has(solutionId)) return null;
  const passThrough = solutionId === "light_button_toggle" || solutionId === "socket_button_toggle";
  const wantPress = String(press || "single").toLowerCase();
  for (const s of solutions || []) {
    if (!s || s.id === id || s.solutionId !== solutionId) continue;
    if (passThrough && trigger && s.trigger
      && (s.trigger.deviceTopicKey !== trigger.deviceTopicKey || s.trigger.controlId !== trigger.controlId)) {
      continue;
    }
    if (passThrough && trigger && s.trigger
      && s.trigger.deviceTopicKey === trigger.deviceTopicKey
      && s.trigger.controlId === trigger.controlId
      && solPress(s) !== wantPress) {
      continue;
    }
    for (const t of Array.isArray(s.targets) ? s.targets : []) {
      const hit = (targets || []).find((x) => x.deviceTopicKey === t.deviceTopicKey && x.controlId === t.controlId);
      if (!hit) continue;
      return {
        ok: false,
        error: "output_taken",
        deviceTopicKey: t.deviceTopicKey,
        controlId: t.controlId,
      };
    }
  }
  return null;
}

/** Два разных постоянных правила на один выход. Одна карточка с двумя целями — не драка. */
export function findContinuousOutputClash(solutions) {
  const by = new Map();
  for (const s of solutions || []) {
    if (!s || !DESK_CONTINUOUS_CARD_IDS.has(s.solutionId)) continue;
    const id = String(s.id || "");
    for (const t of Array.isArray(s.targets) ? s.targets : []) {
      if (!t?.deviceTopicKey || !t?.controlId) continue;
      const key = t.deviceTopicKey + "\0" + t.controlId;
      if (!by.has(key)) by.set(key, new Map());
      by.get(key).set(id, s);
    }
  }
  for (const [key, map] of by) {
    if (map.size < 2) continue;
    const [deviceTopicKey, controlId] = key.split("\0");
    const rows = [...map.values()];
    return {
      ok: false,
      error: "output_busy",
      deviceTopicKey,
      controlId,
      ids: rows.map((s) => String(s.id)),
      other: rows[1].title || rows[1].solutionId || "",
    };
  }
  return null;
}

/** Постоянное правило и расписание на одном выходе. Два крона и пара закат/рассвет остаются. */
export function findScheduleOutputClash(solutions) {
  const by = new Map();
  for (const s of solutions || []) {
    const sid = s?.solutionId;
    const kind = DESK_OCCUPANCY_IDS.has(sid)
      ? ""
      : DESK_CONTINUOUS_CARD_IDS.has(sid)
        ? "c"
        : DESK_CRON_IDS.has(sid) || DESK_ASTRO_IDS.has(sid)
          ? "k"
          : "";
    if (!kind) continue;
    const id = String(s.id || s.solutionId || "");
    for (const t of Array.isArray(s.targets) ? s.targets : []) {
      if (!t?.deviceTopicKey || !t?.controlId) continue;
      const key = t.deviceTopicKey + "\0" + t.controlId;
      if (!by.has(key)) by.set(key, { c: new Map(), k: new Map() });
      by.get(key)[kind].set(id, s);
    }
  }
  for (const [key, bucket] of by) {
    if (!bucket.c.size || !bucket.k.size) continue;
    const [deviceTopicKey, controlId] = key.split("\0");
    const rows = [...bucket.c.values(), ...bucket.k.values()];
    return {
      ok: false,
      error: "output_schedule",
      deviceTopicKey,
      controlId,
      ids: rows.map((s) => String(s.id || s.solutionId || "")),
      other: rows[1]?.title || rows[1]?.solutionId || "",
    };
  }
  return null;
}

/** Два постоянных правила на один выход. Сцена и кнопка на той же линии остаются. */
function clashRow(solutions, id, solutionId, targets, find) {
  const row = { id, solutionId, targets, title: solutionId };
  const rest = (solutions || []).filter((s) => s && s.id !== id);
  return find([...rest, row]);
}

function continuousClash(solutions, id, solutionId, targets) {
  return clashRow(solutions, id, solutionId, targets, findContinuousOutputClash);
}

function scheduleClash(solutions, id, solutionId, targets) {
  return clashRow(solutions, id, solutionId, targets, findScheduleOutputClash);
}

export function upsertDeskSolution(input) {
  const rawId = String(input?.solutionId ?? "").trim();
  const solutionId = rawId === "scene_home" ? "scene_come_home" : rawId;
  const card = DESK_SOLUTION_CARDS.find((c) => c.id === solutionId);
  if (!card) return { ok: false, error: "bad_card" };
  if (card.pour === false) return { ok: false, error: "not_pourable" };
  const trigger = contactOf(input?.trigger);
  if (card.needTrig !== false && !trigger) return { ok: false, error: "need_trigger" };
  let aux = null;
  if (card.needAux) {
    aux = contactOf(input?.aux);
    if (!aux) return { ok: false, error: "need_aux" };
  }
  const rawTargets = Array.isArray(input?.targets) ? input.targets : input?.target ? [input.target] : [];
  const targets = rawTargets
    .map((t) => contactOf(t, { withLevel: Boolean(card.perLoadLevel) }))
    .filter(Boolean)
    .filter((t) => isPourLoad(t.controlId));
  if (!targets.length) {
    return { ok: false, error: rawTargets.length ? "need_load" : "need_target" };
  }
  const doc = readDeskDocument();
  const id =
    String(input?.id ?? "").trim() ||
    `sol_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const params = {};
  for (const f of Array.isArray(card.fields) ? card.fields : []) {
    // Уровень на линии живёт в targets[].level; params.level — только fallback/дефолт.
    if (card.perLoadLevel && f.key === "level") {
      const n = Number(input?.params?.[f.key]);
      params[f.key] = Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : Number(f.def);
      continue;
    }
    const raw = input?.params?.[f.key];
    if (f.kind === "select") {
      const opts = Array.isArray(f.options) ? f.options.map((o) => String(o.v)) : [];
      const v = String(raw ?? f.def ?? "");
      params[f.key] = opts.includes(v) ? v : String(f.def ?? opts[0] ?? "");
      continue;
    }
    if (f.kind === "text") {
      params[f.key] = String(raw ?? f.def ?? "").trim().slice(0, 80);
      continue;
    }
    if (f.kind === "check") {
      params[f.key] = raw === true || raw === 1 || raw === "1" || raw === "on" ? 1 : 0;
      continue;
    }
    const n = Number(raw);
    params[f.key] = Number.isFinite(n) ? n : Number(f.def);
  }
  const nightTargets = card.nightLoads
    ? (Array.isArray(input?.nightTargets) ? input.nightTargets : []).map((t) => contactOf(t)).filter(Boolean)
    : [];
  const row = {
    id,
    solutionId: card.id,
    title: card.title,
    trigger: trigger || null,
    ...(aux ? { aux } : {}),
    targets,
    ...(nightTargets.length ? { nightTargets } : {}),
    ...(Object.keys(params).length ? { params } : {}),
    savedAt: new Date().toISOString(),
  };
  const clash =
    latchClash(doc.solutions, id, card.id, targets, trigger, params.press) ||
    continuousClash(doc.solutions, id, card.id, targets) ||
    scheduleClash(doc.solutions, id, card.id, targets);
  if (clash) return clash;
  const next = doc.solutions.filter((s) => s.id !== id);
  next.push(row);
  let shelves = doc.shelves && typeof doc.shelves === "object" ? doc.shelves : {};
  const stamp = exclusiveDeskCards([card.id]);
  if (stamp.length) {
    for (const t of targets) {
      if (!isPourLoad(t.controlId)) continue;
      const prev = shelves[t.deviceTopicKey]?.channels?.[t.controlId]?.cards;
      const merged = exclusiveDeskCards([...(Array.isArray(prev) ? prev : []), card.id]);
      if (!merged.length) continue;
      shelves = withShelfChannelCards(shelves, t.deviceTopicKey, t.controlId, merged);
    }
  }
  const written = patchDeskDocument({ solutions: next, shelves });
  if (written?.ok === false) return written;
  return { ok: true, solution: row, solutions: next };
}

function shelvesWithoutSolutionCard(shelves, solution, remaining) {
  let next = shelves && typeof shelves === "object" ? shelves : {};
  const targets = Array.isArray(solution?.targets) ? solution.targets : [];
  const sid = String(solution?.solutionId || "");
  if (!sid) return next;
  for (const t of targets) {
    const dk = String(t?.deviceTopicKey || "");
    const cid = String(t?.controlId || "");
    if (!dk || !cid) continue;
    const still = remaining.some((s) => {
      if (String(s?.solutionId || "") !== sid) return false;
      return (Array.isArray(s.targets) ? s.targets : []).some(
        (x) => x?.deviceTopicKey === dk && x?.controlId === cid,
      );
    });
    if (still) continue;
    const prev = next?.[dk]?.channels?.[cid]?.cards;
    if (!Array.isArray(prev) || !prev.includes(sid)) continue;
    next = withShelfChannelCards(
      next,
      dk,
      cid,
      prev.filter((cardId) => cardId !== sid),
    );
  }
  return next;
}

/** Типовые «свет кнопкой» для клавиш одной комнаты — запись зоны на щите. */
export function zoneSolutionIds(solutions, keys, room) {
  const wantRoom = String(room || "").trim().toLowerCase();
  if (!wantRoom) return [];
  const want = new Set();
  for (const k of keys || []) {
    if (String(k?.room || "").trim().toLowerCase() !== wantRoom) continue;
    const dk = String(k?.deviceTopicKey || "").trim();
    const cid = String(k?.controlId || "").trim();
    if (dk && cid) want.add(dk + "\0" + cid);
  }
  const ids = [];
  for (const s of solutions || []) {
    if (String(s?.solutionId || "") !== "light_button_toggle" || !s?.trigger || !s?.id) continue;
    const key = String(s.trigger.deviceTopicKey || "") + "\0" + String(s.trigger.controlId || "");
    if (want.has(key)) ids.push(String(s.id));
  }
  return ids;
}

export function deleteDeskSolution(id) {
  const want = String(id ?? "").trim();
  if (!want) return { ok: false, error: "need_id" };
  const doc = readDeskDocument();
  const row = doc.solutions.find((s) => s.id === want);
  const solutions = doc.solutions.filter((s) => s.id !== want);
  const shelves = shelvesWithoutSolutionCard(doc.shelves, row, solutions);
  const written = patchDeskDocument({ solutions, shelves });
  if (written?.ok === false) return written;
  return { ok: true, solutions };
}
