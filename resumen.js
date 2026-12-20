(() => {
  "use strict";

  const config = window.APP_CONFIG;
  const PEOPLE = ["Manuela", "Marcela", "Sara"];
  const DAYS = ["Lunes", "Martes", "Miércoles", "Jueves", "Viernes", "Sábado", "Domingo"];
  const CACHE_KEY = "limpiezas.supervisor-cache.v1";
  const state = {
    weekStart: mondayOf(new Date()),
    rows: [],
    loading: false,
    requestId: 0
  };
  const $ = (selector) => document.querySelector(selector);

  function mondayOf(date) {
    const result = new Date(date.getFullYear(), date.getMonth(), date.getDate());
    result.setDate(result.getDate() - ((result.getDay() + 6) % 7));
    return result;
  }

  function addDays(date, count) {
    const result = new Date(date);
    result.setDate(result.getDate() + count);
    return result;
  }

  function dateValue(date) {
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
  }

  function formatDateEuropean(value) {
    const iso = String(value || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
    const date = value instanceof Date
      ? value
      : (iso ? new Date(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3])) : new Date(`${normalizeDate(value)}T12:00:00`));
    if (Number.isNaN(date.getTime())) return "";
    return `${String(date.getDate()).padStart(2, "0")}/${String(date.getMonth() + 1).padStart(2, "0")}/${date.getFullYear()}`;
  }

  function formatDayMonth(date) {
    const parts = new Intl.DateTimeFormat("es-ES", { day: "numeric", month: "short" }).formatToParts(date);
    const day = parts.find((part) => part.type === "day")?.value || "";
    const month = (parts.find((part) => part.type === "month")?.value || "").replace(/\.$/, "");
    return `${day} ${month}`;
  }

  function formatWeekdayDate(date) {
    const parts = new Intl.DateTimeFormat("es-ES", { weekday: "long", day: "numeric", month: "short" }).formatToParts(date);
    const getPart = (type) => parts.find((part) => part.type === type)?.value || "";
    const weekday = getPart("weekday");
    return `${weekday.charAt(0).toLocaleUpperCase("es-ES")}${weekday.slice(1)} ${getPart("day")} ${getPart("month").replace(/\.$/, "")}`;
  }

  function updateDateDisplays() {
    ["summary-from", "summary-to"].forEach((id) => {
      const input = $(`#${id}`);
      const display = $(`#${id}-display`);
      const rawValue = input.value.trim();
      const isoValue = rawValue ? parseEuropeanDate(rawValue) : "";
      let error = rawValue && !isoValue ? "Usa el formato dd/mm/aaaa." : "";
      if (!error && id === "summary-to") {
        const fromValue = parseEuropeanDate($("#summary-from").value.trim());
        if (fromValue && isoValue && fromValue > isoValue) {
          error = "Hasta debe ser igual o posterior a Desde.";
        }
      }
      input.setCustomValidity(error);
      input.setAttribute("aria-invalid", String(Boolean(error)));
      display.textContent = error;
    });
  }

  function parseEuropeanDate(value) {
    const match = String(value || "").trim().match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
    if (!match) return "";
    const year = Number(match[3]);
    const month = Number(match[2]) - 1;
    const day = Number(match[1]);
    const date = new Date(year, month, day);
    return date.getFullYear() === year && date.getMonth() === month && date.getDate() === day
      ? dateValue(date)
      : "";
  }

  function normalizeDate(value) {
    if (value instanceof Date && !Number.isNaN(value.getTime())) return dateValue(value);
    const text = String(value || "").trim();
    const iso = text.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (iso) {
      const date = new Date(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]));
      return date.getFullYear() === Number(iso[1]) && date.getMonth() === Number(iso[2]) - 1 && date.getDate() === Number(iso[3])
        ? dateValue(date)
        : "";
    }
    const european = text.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$/);
    if (european) {
      const date = new Date(Number(european[3]), Number(european[2]) - 1, Number(european[1]));
      return date.getFullYear() === Number(european[3]) && date.getMonth() === Number(european[2]) - 1 && date.getDate() === Number(european[1])
        ? dateValue(date)
        : "";
    }
    if (/^\d{1,2}[/-]\d{1,2}[/-]\d{2,4}/.test(text)) return "";
    const parsed = new Date(text);
    return Number.isNaN(parsed.getTime()) ? "" : dateValue(parsed);
  }

  function normalizeName(value) {
    return String(value || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "")
      .toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  }

  function rowKey(row) {
    return `${row.date}|${normalizeName(row.apartment)}`;
  }

  function personFor(row) {
    if (PEOPLE.includes(row.person)) return row.person;
    if (row.apartment === "Casa JC" || row.apartment === "Casa Joaquín Costa") {
      try {
        const overrides = JSON.parse(localStorage.getItem("limpiezas.casa-jc-overrides.v1") || "{}");
        const key = row.apartment === "Casa JC"
          ? row.date
          : `${row.date}|${normalizeName(row.apartment)}`;
        const override = overrides[key] || (row.apartment === "Casa JC" ? overrides[row.date] : "");
        if (PEOPLE.includes(override)) return override;
      } catch (error) {
        console.warn("No se pudo leer el reparto local de Casa JC.", error);
      }
    }
    return config.assignments[row.apartment] || "Sin asignar";
  }

  function cleanRow(raw) {
    const date = normalizeDate(raw.fecha_salida ?? raw.date);
    const apartment = String(raw.apartamento ?? raw.apartment ?? "").trim();
    const person = String(raw.persona ?? raw.person ?? "").trim();
    return {
      date,
      apartment,
      person: PEOPLE.includes(person) ? person : "",
      origin: String(raw.origen ?? raw.origin ?? "reserva"),
      originalDate: normalizeDate(raw.fecha_original ?? raw.originalDate),
      laundry: raw.es_lavanderia === true || String(raw.es_lavanderia).toLowerCase() === "true" || raw.laundry === true
    };
  }

  function readLocalCache() {
    try {
      const dedicated = localStorage.getItem(CACHE_KEY);
      if (dedicated) return JSON.parse(dedicated).map(cleanRow).filter((row) => row.date && row.apartment);
      const shared = localStorage.getItem("limpiezas.records.v1");
      return shared ? JSON.parse(shared).map(cleanRow).filter((row) => row.date && row.apartment) : [];
    } catch (error) {
      console.warn("No se pudo leer la caché local del resumen.", error);
      return [];
    }
  }

  function saveLocalCache(rows) {
    try {
      localStorage.setItem(CACHE_KEY, JSON.stringify(rows));
    } catch (error) {
      console.warn("No se pudo guardar la caché del resumen.", error);
    }
  }

  function hasSupabaseConfig() {
    return Boolean(config.SUPABASE_URL && config.SUPABASE_ANON_KEY && config.SUPABASE_TABLE);
  }

  function activeDataRange() {
    if ($("#query-panel").classList.contains("is-active")) {
      return queryRange();
    }
    return {
      from: dateValue(state.weekStart),
      to: dateValue(addDays(state.weekStart, 6))
    };
  }

  function fetchRangeIsValid(range) {
    return range.valid !== false && (!range.from || !range.to || range.from <= range.to);
  }

  function queryRange() {
    const fromText = $("#summary-from").value.trim();
    const toText = $("#summary-to").value.trim();
    const from = fromText ? parseEuropeanDate(fromText) : "";
    const to = toText ? parseEuropeanDate(toText) : "";
    return {
      from,
      to,
      valid: (!fromText || Boolean(from)) && (!toText || Boolean(to)) && (!from || !to || from <= to)
    };
  }

  async function fetchRowsFromSupabase(range) {
    if (!hasSupabaseConfig()) throw new Error("Faltan las credenciales de Supabase en config.js.");
    const base = config.SUPABASE_URL.replace(/\/+$/, "");
    const params = new URLSearchParams({
      select: "fecha_salida,apartamento,persona,origen,fecha_original,es_lavanderia",
      order: "fecha_salida.asc,apartamento.asc"
    });
    if (range.from) params.append("fecha_salida", `gte.${range.from}`);
    if (range.to) params.append("fecha_salida", `lte.${range.to}`);
    const rows = [];
    for (let offset = 0; ; offset += 1000) {
      const response = await fetch(`${base}/rest/v1/${encodeURIComponent(config.SUPABASE_TABLE)}?${params.toString()}`, {
        headers: {
          apikey: config.SUPABASE_ANON_KEY,
          Authorization: `Bearer ${config.SUPABASE_ANON_KEY}`,
          Range: `${offset}-${offset + 999}`
        }
      });
      const body = await response.text();
      if (!response.ok) throw new Error(`Supabase ${response.status}: ${body || response.statusText}`);
      const batch = body ? JSON.parse(body) : [];
      rows.push(...batch.map(cleanRow).filter((row) => row.date && row.apartment));
      if (batch.length < 1000) break;
    }
    return rows;
  }

  function mergeFetchedRows(fetched, range) {
    const kept = state.rows.filter((row) =>
      (range.from && row.date < range.from) || (range.to && row.date > range.to)
    );
    if (!range.from && !range.to) return fetched;
    const merged = new Map(kept.map((row) => [rowKey(row), row]));
    fetched.forEach((row) => merged.set(rowKey(row), row));
    return Array.from(merged.values());
  }

  function renderWeekRange() {
    const end = addDays(state.weekStart, 6);
    $("#week-range").textContent = `${formatDayMonth(state.weekStart)} – ${formatDayMonth(end)} ${end.getFullYear()}`;
  }

  function rowsInRange(rows, range) {
    return rows.filter((row) => (!range.from || row.date >= range.from) && (!range.to || row.date <= range.to));
  }

  function weeklyRows() {
    return rowsInRange(state.rows, {
      from: dateValue(state.weekStart),
      to: dateValue(addDays(state.weekStart, 6))
    });
  }

  function queryRows() {
    const range = queryRange();
    if (!fetchRangeIsValid(range)) return [];
    const person = $("#person-filter").value;
    const apartment = $("#apartment-filter").value;
    return rowsInRange(state.rows, range).filter((row) => {
      if (person && personFor(row) !== person) return false;
      if (apartment && row.apartment !== apartment) return false;
      return true;
    }).sort((a, b) => a.date.localeCompare(b.date) || a.apartment.localeCompare(b.apartment, "es"));
  }

  function renderWeeklyMetrics(rows) {
    $("#weekly-total-count").textContent = String(rows.length);
    $("#weekly-laundry-count").textContent = String(rows.filter((row) => row.laundry).length);
  }

  function renderQueryMetrics(rows) {
    $("#total-count").textContent = String(rows.length);
    $("#laundry-count").textContent = String(rows.filter((row) => row.laundry).length);
    PEOPLE.forEach((person) => {
      $(`#${person.toLowerCase()}-count`).textContent = String(rows.filter((row) => personFor(row) === person).length);
    });
    $("#visible-count").textContent = `${rows.length} ${rows.length === 1 ? "limpieza" : "limpiezas"}`;
  }

  function makeBadge(text, className) {
    const badge = document.createElement("span");
    badge.className = `origin-badge ${className}`;
    badge.textContent = text;
    return badge;
  }

  function renderGroups(rows, root, dates = []) {
    root.replaceChildren();
    const dayKeys = dates.length ? dates : Array.from(new Set(rows.map((row) => row.date))).sort();
    if (!dayKeys.length) {
      const empty = document.createElement("p");
      empty.className = "day-empty range-empty";
      empty.textContent = "No hay limpiezas para los filtros seleccionados.";
      root.append(empty);
      return;
    }
    dayKeys.forEach((dateKey) => {
      const date = new Date(`${dateKey}T12:00:00`);
      const dayRows = rows.filter((row) => row.date === dateKey)
        .sort((a, b) => a.apartment.localeCompare(b.apartment, "es"));
      const section = document.createElement("section");
      section.className = "day-group";
      const heading = document.createElement("div");
      heading.className = "day-group-heading";
      const title = document.createElement("h3");
      title.textContent = DAYS[(date.getDay() + 6) % 7];
      const dateLabel = document.createElement("span");
      dateLabel.textContent = formatWeekdayDate(date);
      const count = document.createElement("span");
      count.className = "day-count";
      count.textContent = String(dayRows.length);
      heading.append(title, dateLabel, count);
      section.append(heading);

      if (!dayRows.length) {
        const empty = document.createElement("p");
        empty.className = "day-empty";
        empty.textContent = "Sin limpiezas";
        section.append(empty);
      } else {
        const list = document.createElement("ul");
        list.className = "cleaning-list";
        dayRows.forEach((row) => {
          const item = document.createElement("li");
          item.className = "cleaning-item";
          const details = document.createElement("div");
          details.className = "cleaning-main";
          const apartment = document.createElement("strong");
          apartment.textContent = row.apartment;
          const person = document.createElement("span");
          person.textContent = personFor(row);
          details.append(apartment, person);
          const badges = document.createElement("div");
          badges.className = "cleaning-badges";
          if (row.laundry) badges.append(makeBadge("Lavandería", "laundry-badge"));
          if (row.origin === "extra") badges.append(makeBadge("Extra", "extra-badge"));
          if (row.origin === "pospuesta") {
            badges.append(makeBadge("Pospuesta", "postponed-badge"));
            if (row.originalDate) {
              const original = document.createElement("small");
              original.className = "original-date-label";
              original.textContent = `Desde ${formatDateEuropean(row.originalDate)}`;
              badges.append(original);
            }
          }
          item.append(details, badges);
          list.append(item);
        });
        section.append(list);
      }
      root.append(section);
    });
  }

  function renderWeekly() {
    const rows = weeklyRows();
    renderWeeklyMetrics(rows);
    const dates = Array.from({ length: 7 }, (_, index) => dateValue(addDays(state.weekStart, index)));
    renderGroups(rows, $("#weekly-groups"), dates);
  }

  function renderQuery() {
    updateDateDisplays();
    const range = queryRange();
    const valid = fetchRangeIsValid(range);
    const rows = queryRows();
    renderQueryMetrics(rows);
    renderGroups(rows, $("#query-groups"));
    if (!valid) {
      setConnectionStatus(
        "Revisa las fechas: usa dd/mm/aaaa y asegúrate de que Desde no sea posterior a Hasta.",
        true
      );
    }
  }

  function updateApartmentFilter() {
    const select = $("#apartment-filter");
    const previous = select.value;
    const names = new Set(config.apartments);
    state.rows.forEach((row) => names.add(row.apartment));
    select.replaceChildren();
    const all = document.createElement("option");
    all.value = "";
    all.textContent = "Todos los apartamentos";
    select.append(all);
    Array.from(names).filter(Boolean).sort((a, b) => a.localeCompare(b, "es")).forEach((apartment) => {
      const option = document.createElement("option");
      option.value = apartment;
      option.textContent = apartment;
      select.append(option);
    });
    if (names.has(previous)) select.value = previous;
  }

  function setConnectionStatus(message, offline = false) {
    const status = $("#connection-status");
    status.textContent = message;
    status.classList.toggle("is-offline", offline);
    status.hidden = !message;
  }

  async function refreshData() {
    const range = activeDataRange();
    if (!fetchRangeIsValid(range)) {
      state.requestId += 1;
      state.loading = false;
      const refresh = $("#refresh-summary");
      refresh.disabled = false;
      refresh.textContent = "Actualizar datos";
      if ($("#query-panel").classList.contains("is-active")) renderQuery();
      return;
    }
    const requestId = ++state.requestId;
    state.loading = true;
    const refresh = $("#refresh-summary");
    refresh.disabled = true;
    refresh.textContent = "Actualizando…";
    try {
      const rows = await fetchRowsFromSupabase(range);
      if (requestId !== state.requestId) return;
      state.rows = mergeFetchedRows(rows, range);
      saveLocalCache(state.rows);
      updateApartmentFilter();
      renderWeekly();
      renderQuery();
      setConnectionStatus(`Datos actualizados desde Supabase · ${new Date().toLocaleTimeString("es-ES", { hour: "2-digit", minute: "2-digit" })}.`);
    } catch (error) {
      if (requestId !== state.requestId) return;
      console.warn("No se pudieron cargar las limpiezas desde Supabase; se usará la caché local.", error);
      state.rows = readLocalCache();
      updateApartmentFilter();
      renderWeekly();
      renderQuery();
      setConnectionStatus(
        state.rows.length
          ? "Sin conexión · mostrando datos guardados en este dispositivo."
          : "Sin conexión · no hay datos guardados para mostrar.",
        true
      );
    } finally {
      if (requestId === state.requestId) {
        state.loading = false;
        refresh.disabled = false;
        refresh.textContent = "Actualizar datos";
      }
    }
  }

  function exportFilteredCsv() {
    if (!fetchRangeIsValid(queryRange())) {
      renderQuery();
      return;
    }
    const rows = queryRows();
    const quote = (value) => `"${String(value ?? "").replace(/"/g, '""')}"`;
    const csvRows = exportRowsData(rows);
    const csv = `\uFEFF${csvRows.map((row) => row.map(quote).join(";")).join("\r\n")}`;
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    const range = queryRange();
    const filenameRange = { from: range.from || "inicio", to: range.to || "fin" };
    link.download = `resumen-limpiezas-${filenameRange.from}-${filenameRange.to}.csv`;
    document.body.append(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  }

  function exportRowsData(rows) {
    const data = [["Fecha", "Día", "Apartamento", "Persona asignada", "Lavandería", "Origen", "Fecha original"]];
    rows.forEach((row) => {
      const date = new Date(`${row.date}T12:00:00`);
      data.push([
        formatDateEuropean(row.date),
        DAYS[(date.getDay() + 6) % 7],
        row.apartment,
        personFor(row),
        row.laundry ? "Sí" : "No",
        row.origin,
        row.originalDate ? formatDateEuropean(row.originalDate) : ""
      ]);
    });
    return data;
  }

  function exportFilteredXlsx() {
    if (!fetchRangeIsValid(queryRange())) {
      renderQuery();
      return;
    }
    if (!window.XLSX) {
      setConnectionStatus("No se pudo cargar SheetJS. Exporta como CSV o inténtalo de nuevo más tarde.", true);
      return;
    }
    try {
      const workbook = window.XLSX.utils.book_new();
      const worksheet = window.XLSX.utils.aoa_to_sheet(exportRowsData(queryRows()));
      window.XLSX.utils.book_append_sheet(workbook, worksheet, "Limpiezas");
      const range = queryRange();
      const filenameRange = { from: range.from || "inicio", to: range.to || "fin" };
      window.XLSX.writeFile(workbook, `resumen-limpiezas-${filenameRange.from}-${filenameRange.to}.xlsx`);
    } catch (error) {
      console.error("No se pudo exportar el resumen a Excel.", error);
      setConnectionStatus(`No se pudo exportar el archivo Excel: ${error.message || String(error)}`, true);
    }
  }

  function selectTab(tab) {
    const weekly = tab === "weekly";
    $("#weekly-tab").classList.toggle("is-active", weekly);
    $("#weekly-tab").setAttribute("aria-selected", String(weekly));
    $("#query-tab").classList.toggle("is-active", !weekly);
    $("#query-tab").setAttribute("aria-selected", String(!weekly));
    $("#weekly-panel").hidden = !weekly;
    $("#weekly-panel").classList.toggle("is-active", weekly);
    $("#query-panel").hidden = weekly;
    $("#query-panel").classList.toggle("is-active", !weekly);
    if (weekly) renderWeekly();
    else renderQuery();
    refreshData();
  }

  function clearQueryFilters() {
    $("#person-filter").value = "";
    $("#apartment-filter").value = "";
    $("#summary-from").value = "";
    $("#summary-to").value = "";
    updateDateDisplays();
    setConnectionStatus("");
    renderQuery();
    refreshData();
  }

  function moveWeek(offset) {
    state.weekStart = addDays(state.weekStart, offset * 7);
    renderWeekRange();
    renderWeekly();
    refreshData();
  }

  $("#weekly-tab").addEventListener("click", () => selectTab("weekly"));
  $("#query-tab").addEventListener("click", () => selectTab("query"));
  $("#previous-week").addEventListener("click", () => moveWeek(-1));
  $("#next-week").addEventListener("click", () => moveWeek(1));
  $("#current-week").addEventListener("click", () => {
    state.weekStart = mondayOf(new Date());
    renderWeekRange();
    renderWeekly();
    refreshData();
  });
  $("#refresh-summary").addEventListener("click", refreshData);
  $("#export-summary-csv").addEventListener("click", exportFilteredCsv);
  $("#export-summary-xlsx").addEventListener("click", exportFilteredXlsx);
  $("#person-filter").addEventListener("change", renderQuery);
  $("#apartment-filter").addEventListener("change", renderQuery);
  ["summary-from", "summary-to"].forEach((id) => {
    $(`#${id}`).addEventListener("change", () => {
      updateDateDisplays();
      renderQuery();
      refreshData();
    });
    $(`#${id}`).addEventListener("input", updateDateDisplays);
  });
  $("#clear-summary-filters").addEventListener("click", clearQueryFilters);

  renderWeekRange();
  updateDateDisplays();
  updateApartmentFilter();
  renderWeekly();
  renderQuery();
  refreshData();
})();
