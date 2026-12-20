(() => {
  "use strict";

  const config = window.APP_CONFIG;
  const PEOPLE = ["Lavandería", "Manuela", "Marcela", "Sara"];
  const UNASSIGNED_PERSON = "Sin asignar";
  const WEEKDAYS = ["Lunes", "Martes", "Miércoles", "Jueves", "Viernes", "Sábado", "Domingo"];
  const SHEETJS_CDN_URL = "https://cdn.jsdelivr.net/npm/xlsx@0.18.5/dist/xlsx.full.min.js";
  const BUILD_INFO = { version: "2026.12.20-import-diagnostics", date: "2026-12-20" };
  let sheetJsLoadPromise = null;
  const STORAGE = {
    phones: "limpiezas.phones.v1",
    assignments: "limpiezas.casa-jc.v1",
    overrides: "limpiezas.casa-jc-overrides.v1",
    reassigned: "limpiezas.assignment-overrides.v1",
    records: "limpiezas.records.v1",
    baseline: "limpiezas.records-baseline.v1",
    deleted: "limpiezas.records-deleted.v1",
    parse: "limpiezas.parse-summary.v1",
    errors: "limpiezas.errors.v1"
  };
  const state = {
    weekStart: mondayOf(new Date()),
    importedRows: [],
    debug: [],
    baseline: new Map(),
    editingKey: null,
    parseSummary: readJson(STORAGE.parse, { read: 0, imported: 0, ignored: 0, warnings: [] }),
    errors: readJson(STORAGE.errors, []).slice(-30),
    source: "localStorage",
    serverCount: null,
    loading: true
  };

  const $ = (selector) => document.querySelector(selector);
  const cards = $("#cards");
  const weekInput = $("#week-start");

  function readJson(key, fallback) {
    try {
      const value = JSON.parse(localStorage.getItem(key) || "null");
      return value == null ? fallback : value;
    } catch (error) {
      console.warn(`No se pudo leer ${key} del almacenamiento local.`, error);
      return fallback;
    }
  }

  function normalized(value) {
    return String(value || "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLocaleLowerCase("es")
      .replace(/[^a-z0-9]+/g, " ")
      .trim();
  }

  function rowKey(row) {
    const date = normalizeDate(row.date);
    return date ? `${date}|${normalized(row.apartment).replace(/\s+/g, " ")}` : "";
  }

  function isSharedCleaningApartment(apartment) {
    return apartment === "Casa JC" || apartment === "Casa Joaquín Costa";
  }

  function assignmentOverrideKey(apartment, date) {
    const dateKeyValue = normalizeDate(date);
    return apartment === "Casa JC" ? dateKeyValue : `${dateKeyValue}|${normalized(apartment).replace(/\s+/g, " ")}`;
  }

  function assignmentOverrideFor(overrides, apartment, date) {
    return overrides[assignmentOverrideKey(apartment, date)] ||
      (apartment === "Casa JC" ? overrides[normalizeDate(date)] : "");
  }

  function reassignmentFor(row) {
    const person = readJson(STORAGE.reassigned, {})[rowKey(row)];
    return ["Manuela", "Marcela", "Sara"].includes(person) ? person : "";
  }

  function moveReassignment(previousRow, nextRow) {
    const previousKey = rowKey(previousRow);
    const nextKey = rowKey(nextRow);
    if (!previousKey || previousKey === nextKey) return;
    const reassignments = readJson(STORAGE.reassigned, {});
    if (!reassignments[previousKey]) return;
    reassignments[nextKey] = reassignments[previousKey];
    delete reassignments[previousKey];
    try {
      localStorage.setItem(STORAGE.reassigned, JSON.stringify(reassignments));
    } catch (error) {
      console.error("No se pudo actualizar la clave de la reasignación local.", error);
      pushError("localStorage", error.message || String(error));
    }
  }

  function removeReassignment(row) {
    const key = rowKey(row);
    const reassignments = readJson(STORAGE.reassigned, {});
    if (!Object.prototype.hasOwnProperty.call(reassignments, key)) return;
    delete reassignments[key];
    try {
      localStorage.setItem(STORAGE.reassigned, JSON.stringify(reassignments));
    } catch (error) {
      console.error("No se pudo borrar la reasignación local.", error);
      pushError("localStorage", error.message || String(error));
    }
  }

  function normalizeDate(value) {
    const date = value instanceof Date ? value : parseDate(value);
    return date ? dateInputValue(date) : "";
  }

  function cleanRow(row) {
    const date = normalizeDate(row.date ?? row.fecha_salida);
    const apartment = String(row.apartment ?? row.apartamento ?? "").trim();
    const origin = normalizeDbOrigin(row.origin ?? row.origen ?? "import");
    const person = row.person ?? row.persona ?? "";
    return {
      date: parseDate(date),
      apartment,
      person: PEOPLE.includes(person) || (origin === "pospuesta" && person === UNASSIGNED_PERSON) ? person : "",
      origin,
      originalDate: row.originalDate ?? row.fecha_original ?? null
    };
  }

  function serializeRow(row) {
    return {
      date: normalizeDate(row.date),
      apartment: row.apartment,
      person: row.person || "",
      origin: normalizeDbOrigin(row.origin),
      originalDate: row.originalDate ? normalizeDate(row.originalDate) : null
    };
  }

  function toDbRow(row) {
    const date = parseDate(row.date);
    if (!date) throw new Error("No se puede sincronizar una limpieza sin una fecha de salida válida.");
    return {
      fecha_salida: dateInputValue(date),
      semana_key: dateInputValue(mondayOf(date)),
      apartamento: row.apartment,
      apartamento_norm: normalized(row.apartment).replace(/\s+/g, " "),
      persona: assignedPersonForRow(row),
      origen: normalizeDbOrigin(row.origin),
      fecha_original: row.originalDate ? normalizeDate(row.originalDate) : null
    };
  }

  function normalizeDbOrigin(origin) {
    return ["import", "extra", "manual", "pospuesta"].includes(origin) ? origin : "import";
  }

  function toDbRows(rows) {
    return rows
      .map((row, index) => ({ row, index, date: parseDate(row.date ?? row.fecha_salida) }))
      .filter(({ row, index, date }) => {
        if (date) return true;
        console.warn("Se descartó una fila sin fecha válida antes de sincronizar con Supabase.", { index, row });
        return false;
      })
      .map(({ row, date }) => {
        const payload = toDbRow({ ...row, date });
        if (!payload.semana_key || !["import", "extra", "manual", "pospuesta"].includes(payload.origen)) {
          throw new Error("El payload de Supabase contiene una semana_key u origen no válido.");
        }
        return payload;
      });
  }

  function fromDbRow(row) {
    return cleanRow({
      date: row.fecha_salida,
      apartment: row.apartamento,
      person: row.persona,
      origin: row.origen,
      originalDate: row.fecha_original
    });
  }

  function rowsMap(rows) {
    return new Map(rows.map((row) => [rowKey(row), serializeRow(row)]));
  }

  function rowsEqual(left, right) {
    return JSON.stringify(serializeRow(left)) === JSON.stringify(serializeRow(right));
  }

  function mondayOf(date) {
    const result = new Date(date.getFullYear(), date.getMonth(), date.getDate());
    const offset = (result.getDay() + 6) % 7;
    result.setDate(result.getDate() - offset);
    return result;
  }

  function dateInputValue(date) {
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
  }

  function formatDateEuropean(value) {
    const date = value instanceof Date ? value : parseDate(value);
    if (!date) return "";
    return `${String(date.getDate()).padStart(2, "0")}/${String(date.getMonth() + 1).padStart(2, "0")}/${date.getFullYear()}`;
  }

  function formatWeekdayDate(date) {
    const parts = new Intl.DateTimeFormat("es-ES", { weekday: "long" }).formatToParts(date);
    const getPart = (type) => parts.find((part) => part.type === type)?.value || "";
    const weekday = getPart("weekday");
    return `${date.getDate()} ${weekday.charAt(0).toLocaleUpperCase("es-ES")}${weekday.slice(1)}`;
  }

  function formatTimestampEuropean(value) {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return String(value);
    return `${formatDateEuropean(date)} ${date.toLocaleTimeString("es-ES", { hour: "2-digit", minute: "2-digit" })}`;
  }

  function updateDateDisplays() {
    [
      ["#week-start", "#week-start-display"],
      ["#postpone-date", "#postpone-date-display"],
      ["#filter-from", "#filter-from-display"],
      ["#filter-to", "#filter-to-display"],
      ["#record-date", "#record-date-display"]
    ].forEach(([inputSelector, displaySelector]) => {
      const input = $(inputSelector);
      const display = $(displaySelector);
      if (input && display) display.textContent = input.value ? `Formato español: ${formatDateEuropean(input.value)}` : "";
    });
  }

  function parseDate(value) {
    if (value instanceof Date && !Number.isNaN(value.getTime())) return new Date(value.getFullYear(), value.getMonth(), value.getDate());
    if (typeof value === "number" && value > 20000 && value < 80000 && window.XLSX) {
      const parsed = window.XLSX.SSF.parse_date_code(value);
      if (parsed) return new Date(parsed.y, parsed.m - 1, parsed.d);
    }
    const text = String(value || "").trim();
    if (!text) return null;
    let match = text.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{2,4})(?:\b|$)/);
    if (match) {
      let year = Number(match[3]);
      if (year < 100) year += year < 70 ? 2000 : 1900;
      const result = new Date(year, Number(match[2]) - 1, Number(match[1]));
      return isValidDateParts(result, year, Number(match[2]) - 1, Number(match[1])) ? result : null;
    }
    match = text.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?=$|T|\s)/);
    if (match) {
      const year = Number(match[1]);
      const month = Number(match[2]) - 1;
      const day = Number(match[3]);
      const result = new Date(year, month, day);
      return isValidDateParts(result, year, month, day) ? result : null;
    }
    if (/^\d{1,2}[/-]\d{1,2}[/-]\d{2,4}/.test(text)) return null;
    if (!/[a-záéíóúñ]/i.test(text)) return null;
    const timestamp = Date.parse(text);
    if (Number.isNaN(timestamp)) return null;
    const parsedDate = new Date(timestamp);
    return new Date(parsedDate.getFullYear(), parsedDate.getMonth(), parsedDate.getDate());
  }

  function isValidDateParts(date, year, month, day) {
    return date.getFullYear() === year && date.getMonth() === month && date.getDate() === day;
  }

  function detectDelimiter(line) {
    const candidates = ["\t", ";", ","];
    return candidates.sort((a, b) => line.split(b).length - line.split(a).length)[0];
  }

  function splitDelimitedLine(line, delimiter) {
    const cells = [];
    let current = "";
    let quoted = false;
    for (let index = 0; index < line.length; index += 1) {
      const char = line[index];
      if (char === '"' && line[index + 1] === '"' && quoted) {
        current += '"';
        index += 1;
      } else if (char === '"') {
        quoted = !quoted;
      } else if (char === delimiter && !quoted) {
        cells.push(current.trim());
        current = "";
      } else {
        current += char;
      }
    }
    cells.push(current.trim());
    return cells;
  }

  function parsePastedRows(text) {
    const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/).filter((line) => line.trim());
    if (!lines.length) return [];
    const delimiter = detectDelimiter(lines[0]);
    return lines.map((line) => splitDelimitedLine(line, delimiter));
  }

  function ensureSheetJS() {
    if (window.XLSX) return Promise.resolve(window.XLSX);
    if (sheetJsLoadPromise) return sheetJsLoadPromise;
    sheetJsLoadPromise = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = SHEETJS_CDN_URL;
      script.async = true;
      script.onload = () => {
        if (window.XLSX) resolve(window.XLSX);
        else reject(new Error("SheetJS se cargó, pero no se encontró window.XLSX."));
      };
      script.onerror = () => reject(new Error(`No se pudo cargar SheetJS desde ${SHEETJS_CDN_URL}.`));
      document.head.append(script);
    }).catch((error) => {
      sheetJsLoadPromise = null;
      throw error;
    });
    return sheetJsLoadPromise;
  }

  function decodeFileText(data) {
    const bytes = new Uint8Array(data);
    const encoding = bytes[0] === 0xff && bytes[1] === 0xfe
      ? "utf-16le"
      : (bytes[0] === 0xfe && bytes[1] === 0xff ? "utf-16be" : "utf-8");
    return new TextDecoder(encoding).decode(data).replace(/^\uFEFF/, "");
  }

  function rowsFromHtmlTable(text) {
    if (!/<table[\s>]/i.test(text)) return [];
    const documentFromFile = new DOMParser().parseFromString(text, "text/html");
    const firstTable = documentFromFile.querySelector("table");
    if (!firstTable) return [];
    return Array.from(firstTable.querySelectorAll("tr"))
      .map((row) => Array.from(row.querySelectorAll("th, td"), (cell) => cell.textContent.trim()))
      .filter((row) => row.some(Boolean));
  }

  async function readImportFile(file, extension) {
    const data = await file.arrayBuffer();
    let spreadsheetError = null;
    try {
      const XLSX = await ensureSheetJS();
      const workbook = XLSX.read(data, { type: "array", cellDates: true, sheets: 0 });
      const firstSheetName = workbook.SheetNames[0];
      if (!firstSheetName) throw new Error("El archivo no contiene ninguna hoja.");
      const rows = XLSX.utils.sheet_to_json(workbook.Sheets[firstSheetName], {
        header: 1,
        raw: true,
        defval: ""
      });
      if (!rows.length) throw new Error("La hoja del archivo está vacía.");
      return { rows, warnings: [] };
    } catch (error) {
      spreadsheetError = error;
    }

    if (!["csv", "xls"].includes(extension)) throw spreadsheetError;

    const text = decodeFileText(data);
    const htmlRows = extension === "xls" ? rowsFromHtmlTable(text) : [];
    const fallbackRows = htmlRows.length ? htmlRows : parsePastedRows(text);
    if (!fallbackRows.length) {
      const fallbackDescription = extension === "xls"
        ? "El respaldo como texto/HTML/CSV no encontró filas legibles."
        : "El respaldo CSV no encontró filas legibles.";
      throw new Error(`${spreadsheetError.name || "Error"}: ${spreadsheetError.message}. ${fallbackDescription}`);
    }
    return {
      rows: fallbackRows,
      warnings: [`SheetJS no pudo interpretar el archivo (${spreadsheetError.name || "Error"}: ${spreadsheetError.message}); se usó lectura de respaldo ${htmlRows.length ? "HTML" : "texto/CSV"}.`]
    };
  }

  function findPreferredHeader(headers, preferredNames, allowContains = false) {
    const normalizedHeaders = headers.map((header) => normalized(header));
    for (const name of preferredNames) {
      const index = normalizedHeaders.findIndex((header) => header === name);
      if (index >= 0) return index;
    }
    if (!allowContains) return -1;
    for (const name of preferredNames) {
      const index = normalizedHeaders.findIndex((header) => header.includes(name));
      if (index >= 0) return index;
    }
    return -1;
  }

  function findApartmentColumn(headers) {
    return headers.findIndex((header) => normalized(header) === "rental");
  }

  function findDepartureColumn(headers) {
    return headers.findIndex((header) => normalized(header) === "departure");
  }

  function identifyColumns(rows) {
    const scanLimit = Math.min(rows.length, 5);
    let recognizedHeader = null;
    for (let headerIndex = 0; headerIndex < scanLimit; headerIndex += 1) {
      const headers = rows[headerIndex].map((cell) => String(cell || ""));
      const dateIndex = findDepartureColumn(headers);
      const apartmentIndex = findApartmentColumn(headers);
      if (dateIndex >= 0 && apartmentIndex >= 0) return { headerIndex, dateIndex, apartmentIndex };
      const normalizedHeaders = headers.map((header) => normalized(header));
      const isRentalHeader = normalizedHeaders.some((header) =>
        ["reference", "status", "source", "reservation date", "rental", "arrival", "departure", "client name", "client email"].includes(header)
      );
      if ((isRentalHeader || dateIndex >= 0 || apartmentIndex >= 0) && !recognizedHeader) {
        recognizedHeader = { headerIndex, dateIndex, apartmentIndex };
      }
    }
    if (recognizedHeader) {
      return {
        ...recognizedHeader,
        apartmentIndex: recognizedHeader.apartmentIndex >= 0 ? recognizedHeader.apartmentIndex : 4,
        dateIndex: recognizedHeader.dateIndex >= 0 ? recognizedHeader.dateIndex : 7
      };
    }
    return rows.length ? { headerIndex: 0, apartmentIndex: 4, dateIndex: 7 } : null;
  }

  function logXlsImportDiagnostics(rows, fileName) {
    const columns = identifyColumns(rows);
    const headerIndex = columns?.headerIndex ?? 0;
    const headers = (rows[headerIndex] || []).map((cell) => String(cell || "").trim());
    const firstRawRow = rows[headerIndex + 1] || [];
    const apartmentIndex = columns?.apartmentIndex ?? -1;
    const dateIndex = columns?.dateIndex ?? -1;
    const apartmentColumn = apartmentIndex >= 0 ? headers[apartmentIndex] : "(ninguna detectada)";
    const departureColumn = dateIndex >= 0 ? headers[dateIndex] : "(ninguna detectada)";
    const referenceIndex = findPreferredHeader(headers, ["reference"]);
    const matchingReferenceRows = apartmentIndex < 0 || dateIndex < 0 || referenceIndex < 0
      ? []
      : rows.slice(headerIndex + 1).reduce((invalidRows, row, offset) => {
        const apartment = String(row[apartmentIndex] || "").trim();
        const reference = referenceIndex >= 0 ? String(row[referenceIndex] || "").trim() : "";
        const departure = parseDate(row[dateIndex]);
        if (apartment && departure && reference && normalized(apartment) === normalized(reference)) {
          invalidRows.push(headerIndex + offset + 2);
        }
        return invalidRows;
      }, []);

    console.log("[Rental Ninja .xls importación]", {
      file: fileName,
      buildVersion: BUILD_INFO.version,
      buildDate: BUILD_INFO.date,
      detectedHeaders: headers,
      firstRawRow,
      selectedApartmentColumn: { name: apartmentColumn, index: apartmentIndex },
      selectedDepartureColumn: { name: departureColumn, index: dateIndex }
    });

    if (!matchingReferenceRows.length) return null;
    return `Revisa el archivo .xls: se eligió la columna «${apartmentColumn}» para apartamento. En las fila(s) ${matchingReferenceRows.join(", ")}, el apartamento coincide con REFERENCE.`;
  }

  function rowsToReservations(rows) {
    const columns = identifyColumns(rows);
    const reservations = [];
    const issues = [];

    if (columns) {
      if (columns.dateIndex < 0 || columns.apartmentIndex < 0) {
        issues.push("No se encontraron columnas válidas de salida (DEPARTURE/check-out/salida) y apartamento (RENTAL u otra columna admitida).");
        const dataRows = Math.max(0, rows.length - columns.headerIndex - 1);
        rows.slice(columns.headerIndex + 1).forEach((row, index) => {
          if (row.some((cell) => String(cell || "").trim())) {
            warnDiscardedImportRow(columns.headerIndex + index + 2, row, "No se detectaron columnas válidas de fecha y apartamento.");
          }
        });
        return { reservations, issues, read: dataRows, ignored: dataRows };
      }
      let consideredRows = 0;
      for (let index = columns.headerIndex + 1; index < rows.length; index += 1) {
        const row = rows[index];
        const apartment = String(row[columns.apartmentIndex] || "").trim();
        const rawDeparture = row[columns.dateIndex];
        if (!apartment || rawDeparture === undefined || rawDeparture === null || String(rawDeparture).trim() === "") {
          if (row.some((cell) => String(cell || "").trim())) {
            warnDiscardedImportRow(index + 1, row, "Falta el apartamento o la fecha de salida.");
          }
          continue;
        }
        consideredRows += 1;
        const date = parseDate(rawDeparture);
        if (isReservationCode(apartment)) {
          issues.push(`Fila ${index + 1}: se ignoró «${apartment}» porque parece un código de reserva, no un apartamento.`);
          warnDiscardedImportRow(index + 1, row, "El valor del apartamento parece un código de reserva.");
          continue;
        }
        if (!date) {
          issues.push(`Fila ${index + 1}: no se reconoció la fecha de salida (${String(rawDeparture).trim()}).`);
          warnDiscardedImportRow(index + 1, row, "La fecha de salida no es válida.");
          continue;
        }
        addReservation(apartment, date, reservations, issues, index + 1, row);
      }
      return { reservations, issues, read: consideredRows, ignored: Math.max(0, consideredRows - reservations.length) };
    }

    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index];
      const values = row.map((cell) => String(cell || "").trim()).filter(Boolean);
      const dateCell = row.find((cell) => parseDate(cell));
      const date = parseDate(dateCell);
      if (!date) {
        if (values.length) warnDiscardedImportRow(index + 1, row, "No se encontró una fecha de salida válida.");
        continue;
      }
      const apartment = values.find((value) => !parseDate(value) && !/^(fecha|salida|check.?out|departure|apartamento|apartment)$/i.test(value));
      if (apartment) addReservation(apartment, date, reservations, issues, index + 1, row);
      else warnDiscardedImportRow(index + 1, row, "No se encontró el nombre del apartamento.");
    }
    if (!reservations.length && !issues.length) issues.push("No se encontraron filas. Comprueba que la tabla incluya la fecha de salida y el apartamento.");
    return { reservations, issues, read: rows.length, ignored: Math.max(0, rows.length - reservations.length) };
  }

  function isReservationCode(value) {
    return /^[A-Za-z0-9]{8,12}$/.test(String(value || "").trim());
  }

  function warnDiscardedImportRow(index, row, reason) {
    console.warn("Fila descartada al importar.", { index, row, reason });
  }

  function addReservation(rawName, date, reservations, issues, lineNumber, row) {
    const rawValue = String(rawName || "").trim();
    if (isReservationCode(rawValue)) {
      issues.push(`Fila ${lineNumber}: se ignoró «${rawValue}» porque parece un código de reserva, no un apartamento.`);
      warnDiscardedImportRow(lineNumber, row, "El valor del apartamento parece un código de reserva.");
      return;
    }
    const apartment = matchApartment(rawValue);
    if (apartment === "REVIEW_JC") {
      issues.push(`Fila ${lineNumber}: «${rawName}» necesita revisión. Indica Joaquín Costa 1 o Joaquín Costa ático.`);
      warnDiscardedImportRow(lineNumber, row, "El nombre requiere revisión para identificar el apartamento.");
    } else if (!apartment) {
      issues.push(`Fila ${lineNumber}: no se reconoció el apartamento «${rawName}».`);
      warnDiscardedImportRow(lineNumber, row, "No se reconoció el nombre del apartamento.");
    } else {
      reservations.push({ apartment, date });
    }
  }

  function matchApartment(rawName) {
    const value = normalized(rawName);
    if (!value) return null;
    if (value.includes("casa jc")) return "Casa JC";
    if (value.includes("casa joaquin costa")) return "Casa Joaquín Costa";
    if (/joaquin costa/.test(value)) {
      if (/\b(atico|at)\b/.test(value)) return "Joaquín Costa ático";
      if (/\b(1|uno)\b/.test(value)) return "Joaquín Costa 1";
      return "REVIEW_JC";
    }
    const matches = config.apartments.filter((apartment) => !isSharedCleaningApartment(apartment) && value.includes(normalized(apartment)));
    if (matches.length) return matches.sort((a, b) => normalized(b).length - normalized(a).length)[0];
    const aliasMatches = [
      ["fernandez y gonzalez", "Fernández y González"],
      ["santas patronas", "Santas Patronas"],
      ["dona elvira", "Doña Elvira"],
      ["lecha marzo", "Lecha Marzo"],
      ["azofaifo", "Azofaifo"],
      ["placentines", "Placentines"],
      ["calatrava", "Calatrava"],
      ["murillo", "Murillo"],
      ["las setas", "Las Setas"],
      ["santa cruz", null],
      ["trajano", "Trajano"]
    ];
    for (const [needle, apartment] of aliasMatches) {
      if (value.includes(needle)) {
        if (needle === "santa cruz") {
          if (/atico|at/.test(value)) return "Santa Cruz ático";
          if (/\b2\b/.test(value)) return "Santa Cruz 2";
          if (/\b1\b/.test(value)) return "Santa Cruz 1";
          return null;
        }
        return apartment;
      }
    }
    return null;
  }

  function assignmentFor(apartment, date, counts) {
    if (!isSharedCleaningApartment(apartment)) return config.assignments[apartment];
    const saraToday = counts.Sara.get(dateKey(date)) || 0;
    const manuelaToday = counts.Manuela.get(dateKey(date)) || 0;
    return saraToday > manuelaToday ? "Manuela" : "Sara";
  }

  function dateKey(date) {
    return dateInputValue(date);
  }

  function scheduleRows(reservations) {
    const weekDates = Array.from({ length: 7 }, (_, index) => {
      const date = new Date(state.weekStart);
      date.setDate(date.getDate() + index);
      return date;
    });
    const rowsByPerson = Object.fromEntries(PEOPLE.map((person) => [person, weekDates.map(() => [])]));
    const dailyCounts = { Sara: new Map(), Manuela: new Map() };
    const weekRows = reservations
      .map(cleanRow)
      .filter((reservation) => reservation.date && reservation.date >= weekDates[0] && reservation.date <= weekDates[6])
      .sort((a, b) => a.date - b.date || config.apartments.indexOf(a.apartment) - config.apartments.indexOf(b.apartment));
    const reassignments = readJson(STORAGE.reassigned, {});
    const fixedRows = weekRows.filter((reservation) =>
      !isSharedCleaningApartment(reservation.apartment) &&
      !(reservation.origin === "pospuesta" && reservation.person === UNASSIGNED_PERSON)
    );
    for (const reservation of fixedRows) {
      const reassigned = reassignments[rowKey(reservation)];
      const owner = ["Manuela", "Marcela", "Sara"].includes(reassigned)
        ? reassigned
        : (reservation.person || config.assignments[reservation.apartment]);
      const dayIndex = Math.round((reservation.date - weekDates[0]) / 86400000);
      if (!owner || dayIndex < 0 || dayIndex > 6) continue;
      rowsByPerson[owner][dayIndex].push(reservation.apartment);
      if (owner === "Sara" || owner === "Manuela") {
        dailyCounts[owner].set(dateKey(reservation.date), (dailyCounts[owner].get(dateKey(reservation.date)) || 0) + 1);
      }
    }

    const overrides = readJson(STORAGE.overrides, {});
    for (const reservation of weekRows.filter((item) => isSharedCleaningApartment(item.apartment))) {
      if (reservation.origin === "pospuesta" && reservation.person === UNASSIGNED_PERSON) continue;
      const key = dateKey(reservation.date);
      const reassigned = reassignments[rowKey(reservation)];
      const override = assignmentOverrideFor(overrides, reservation.apartment, reservation.date);
      const explicitPerson = reservation.person &&
        ["Sara", "Manuela"].includes(reservation.person) &&
        ["pospuesta", "manual", "extra"].includes(reservation.origin);
      const owner = ["Manuela", "Marcela", "Sara"].includes(reassigned)
        ? reassigned
        : (override === "Sara" || override === "Manuela"
          ? override
          : (explicitPerson ? reservation.person : assignmentFor(reservation.apartment, reservation.date, dailyCounts)));
      const dayIndex = Math.round((reservation.date - weekDates[0]) / 86400000);
      if (!owner || dayIndex < 0 || dayIndex > 6) continue;
      rowsByPerson[owner][dayIndex].push(reservation.apartment);
      if (owner === "Sara" || owner === "Manuela") {
        dailyCounts[owner].set(key, (dailyCounts[owner].get(key) || 0) + 1);
      }
      reservation.person = owner;
    }

    for (let index = 0; index < 7; index += 1) {
      const aptSet = new Set(weekRows.filter((row) => dateKey(row.date) === dateKey(weekDates[index])).map((row) => row.apartment));
      rowsByPerson["Lavandería"][index] = Array.from(aptSet).sort((a, b) => config.apartments.indexOf(a) - config.apartments.indexOf(b));
    }
    return { weekDates, rowsByPerson, weekRows };
  }

  function formatMessage(weekDates, dayRows) {
    return weekDates.map((date, index) => {
      const apartments = dayRows[index].map((apartment) => apartment === "Santa Cruz ático" ? "Santa Cruz Ático" : apartment);
      return [formatWeekdayDate(date), ...apartments].join("\n");
    }).join("\n\n");
  }

  function renderCards() {
    const schedule = scheduleRows(state.importedRows);
    renderManualControls(schedule.weekRows);
    cards.replaceChildren();
    PEOPLE.forEach((person) => {
      const message = formatMessage(schedule.weekDates, schedule.rowsByPerson[person]);
      const count = schedule.rowsByPerson[person].reduce((total, day) => total + day.length, 0);
      const card = document.createElement("article");
      card.className = "person-card";
      card.style.setProperty("--dot-color", personColor(person));

      const heading = document.createElement("div");
      heading.className = "card-heading";
      const titleWrap = document.createElement("div");
      titleWrap.className = "person-title";
      const dot = document.createElement("span");
      dot.className = "person-dot";
      dot.setAttribute("aria-hidden", "true");
      const title = document.createElement("h3");
      title.textContent = person;
      titleWrap.append(dot, title);
      const countPill = document.createElement("span");
      countPill.className = "job-count";
      countPill.textContent = `${count} ${count === 1 ? "limpieza" : "limpiezas"}`;
      heading.append(titleWrap, countPill);

      const plainText = document.createElement("pre");
      plainText.hidden = true;
      plainText.textContent = message;
      const scheduleView = renderCardSchedule(person, schedule);
      const actions = document.createElement("div");
      actions.className = "card-actions";
      const phone = getPhone(person);
      const send = document.createElement("a");
      send.className = "send-button";
      send.textContent = `Enviar a ${person}`;
      if (phone) {
        send.href = `https://wa.me/${encodeURIComponent(phone)}?text=${encodeURIComponent(plainText.textContent)}`;
        send.target = "_blank";
        send.rel = "noopener noreferrer";
      } else {
        send.href = "#";
        send.setAttribute("aria-disabled", "true");
        send.title = "Añade el teléfono en Ajustes para habilitar el envío";
        send.addEventListener("click", (event) => event.preventDefault());
      }
      const copy = document.createElement("button");
      copy.className = "copy-button";
      copy.type = "button";
      copy.textContent = "Copiar";
      copy.addEventListener("click", () => copyMessage(plainText.textContent, copy));
      actions.append(send, copy);
      card.append(heading, scheduleView, plainText);
      card.append(actions);
      cards.append(card);
    });

    updateDebug();
    refreshDiagnostics();
  }

  function renderCardSchedule(person, schedule) {
    const container = document.createElement("div");
    container.className = "card-schedule";
    schedule.weekDates.forEach((date, dayIndex) => {
      const day = document.createElement("section");
      day.className = "card-day";
      const heading = document.createElement("h4");
      heading.className = "card-day-heading";
      heading.textContent = formatWeekdayDate(date);
      const list = document.createElement("ul");
      list.className = "card-apartments";
      const apartments = schedule.rowsByPerson[person][dayIndex];
      if (!apartments.length) {
        const empty = document.createElement("li");
        empty.className = "card-day-empty";
        empty.textContent = "Sin limpiezas";
        list.append(empty);
      }
      apartments.forEach((apartment) => {
        const row = schedule.weekRows.find((candidate) =>
          dateKey(candidate.date) === dateKey(date) &&
          candidate.apartment === apartment
        );
        const item = document.createElement("li");
        item.className = "card-apartment";
        const name = document.createElement("span");
        name.className = "card-apartment-name";
        name.textContent = apartment === "Santa Cruz ático" ? "Santa Cruz Ático" : apartment;
        item.append(name);
        if (person !== "Lavandería" && row) {
          const button = document.createElement("button");
          button.type = "button";
          button.className = "reassign-button";
          button.textContent = "⇄";
          button.title = `Intercambiar ${apartment}`;
          button.setAttribute("aria-label", `Intercambiar ${apartment} del ${formatWeekdayDate(row.date)}`);
          button.disabled = state.loading;
          button.setAttribute("aria-expanded", "false");
          const select = document.createElement("select");
          select.className = "reassign-select";
          select.setAttribute("aria-label", `Reasignar ${apartment} del ${formatWeekdayDate(row.date)}`);
          select.hidden = true;
          if (reassignmentFor(row)) {
            const automatic = document.createElement("option");
            automatic.value = "automatic";
            automatic.textContent = "Automático";
            select.append(automatic);
          }
          ["Manuela", "Marcela", "Sara"].filter((candidate) => candidate !== person).forEach((candidate) => {
            const option = document.createElement("option");
            option.value = candidate;
            option.textContent = candidate;
            select.append(option);
          });
          button.addEventListener("click", () => {
            select.hidden = !select.hidden;
            button.setAttribute("aria-expanded", String(!select.hidden));
            if (!select.hidden) select.focus();
          });
          select.addEventListener("change", () => applyReassignment(row, select.value));
          item.append(button, select);
        }
        list.append(item);
      });
      day.append(heading, list);
      container.append(day);
    });
    return container;
  }

  async function applyReassignment(row, selectedPerson) {
    const key = rowKey(row);
    const reassignments = readJson(STORAGE.reassigned, {});
    if (selectedPerson === "automatic") delete reassignments[key];
    else if (["Manuela", "Marcela", "Sara"].includes(selectedPerson)) reassignments[key] = selectedPerson;
    else return;
    try {
      localStorage.setItem(STORAGE.reassigned, JSON.stringify(reassignments));
    } catch (error) {
      console.error("No se pudo guardar la reasignación local.", error);
      pushError("localStorage", error.message || String(error));
      $("#save-status").textContent = `No se pudo guardar la reasignación local: ${error.message || String(error)}`;
      $("#save-status").classList.add("is-error");
      return;
    }

    persistLocalRecords();
    renderCards();
    refreshPostponeOptions();
    renderRegister();
    await syncReassignedRowsForDate(row.date);
  }

  async function syncReassignedRowsForDate(date) {
    const key = dateKey(date);
    const rows = state.importedRows.filter((row) => row.date && dateKey(row.date) === key);
    if (!hasSupabaseConfig()) {
      $("#save-status").textContent = "Reasignación guardada en este dispositivo; Supabase no está configurado.";
      $("#save-status").classList.remove("is-error");
      return;
    }
    if (!rows.length) return;
    try {
      const newRowsCount = rows.filter((row) => !state.baseline.has(rowKey(row))).length;
      await upsertSupabaseRows(rows);
      rows.forEach((row) => state.baseline.set(rowKey(row), serializeRow(row)));
      state.source = "Supabase";
      state.serverCount = (state.serverCount || 0) + newRowsCount;
      persistLocalRecords();
      $("#save-status").textContent = "Reasignación sincronizada con Supabase.";
      $("#save-status").classList.remove("is-error");
      refreshDiagnostics();
    } catch (error) {
      console.error("No se pudo sincronizar la reasignación con Supabase.", error);
      pushError("Supabase", error.message || String(error));
      state.source = "localStorage (pendiente de sincronizar)";
      persistLocalRecords();
      $("#save-status").textContent = `Reasignación guardada localmente; Supabase no pudo actualizarse. ${error.message || ""}`;
      $("#save-status").classList.add("is-error");
    }
  }

  function renderManualControls(weekRows) {
    const container = $("#manual-controls");
    const shared = weekRows.filter((row) => isSharedCleaningApartment(row.apartment));
    container.replaceChildren();
    container.hidden = shared.length === 0;
    if (!shared.length) return;
    const overrides = readJson(STORAGE.overrides, {});
    shared.forEach((reservation) => {
      const key = rowKey(reservation);
      const overrideKey = assignmentOverrideKey(reservation.apartment, reservation.date);
      const control = document.createElement("label");
      control.className = "manual-control";
      const text = document.createElement("span");
      const title = document.createElement("strong");
      title.textContent = reservation.apartment;
      const dateLabel = document.createElement("span");
      dateLabel.textContent = formatWeekdayDate(reservation.date);
      text.append(title, dateLabel);
      const select = document.createElement("select");
      select.setAttribute("aria-label", `Asignar ${reservation.apartment} del ${dateLabel.textContent}`);
      select.disabled = state.loading;
      [["", "Automático"], ["Sara", "Sara"], ["Manuela", "Manuela"]].forEach(([value, label]) => {
        const option = document.createElement("option");
        option.value = value;
        option.textContent = label;
        select.append(option);
      });
      select.value = assignmentOverrideFor(overrides, reservation.apartment, reservation.date) ||
        (["manual", "pospuesta"].includes(reservation.origin) ? reservation.person : "") || "";
      select.addEventListener("change", () => {
        const latest = readJson(STORAGE.overrides, {});
        if (select.value) latest[overrideKey] = select.value;
        else delete latest[overrideKey];
        const source = state.importedRows.find((row) => rowKey(row) === key);
        if (source && ["manual", "pospuesta"].includes(source.origin)) source.person = select.value;
        try {
          localStorage.setItem(STORAGE.overrides, JSON.stringify(latest));
          persistLocalRecords();
          renderCards();
          refreshPostponeOptions();
          renderRegister();
        } catch (error) {
          console.error("No se pudo guardar el cambio manual de asignación.", error);
          setStatus("No se pudo guardar el cambio manual en este dispositivo.", true);
        }
      });
      control.append(text, select);
      container.append(control);
    });
  }

  function personColor(person) {
    return { "Lavandería": "#737d79", Manuela: "#bd7a40", Marcela: "#8a70bd", Sara: "#3980a1" }[person];
  }

  function getPhone(person) {
    const saved = readJson(STORAGE.phones, {});
    return String(saved[person] ?? config.phones[person] ?? "").replace(/\D/g, "");
  }

  async function copyMessage(message, button) {
    try {
      await navigator.clipboard.writeText(message);
      button.textContent = "¡Copiado!";
      window.setTimeout(() => { button.textContent = "Copiar"; }, 1600);
    } catch (error) {
      console.error("No se pudo copiar el mensaje.", error);
      $("#import-status").textContent = "No se pudo copiar automáticamente. Selecciona y copia el texto del mensaje.";
      $("#import-status").classList.add("is-error");
    }
  }

  function updateDebug() {
    const container = $("#debug-content");
    const issues = state.debug.slice();
    const outOfWeek = state.importedRows.filter((row) => row.date < state.weekStart || row.date > endOfWeek(state.weekStart)).length;
    if (outOfWeek) issues.push(`${outOfWeek} fila(s) válida(s) están fuera de la semana seleccionada y no aparecen en los mensajes.`);
    $("#debug-count").textContent = String(issues.length);
    container.replaceChildren();
    if (!issues.length) {
      container.textContent = state.importedRows.length ? "Sin avisos. Las filas reconocidas están incluidas en la semana." : "Importa una tabla para ver los avisos de lectura y reparto.";
      return;
    }
    const list = document.createElement("ul");
    issues.forEach((issue) => {
      const item = document.createElement("li");
      item.textContent = issue;
      list.append(item);
    });
    container.append(list);
  }

  function endOfWeek(start) {
    const date = new Date(start);
    date.setDate(date.getDate() + 6);
    return date;
  }

  function persistLocalRecords() {
    try {
      localStorage.setItem(STORAGE.records, JSON.stringify(state.importedRows.map(serializeRow)));
      localStorage.setItem(STORAGE.baseline, JSON.stringify(Array.from(state.baseline.values())));
      const currentKeys = rowsMap(state.importedRows);
      const deleted = Array.from(state.baseline.entries())
        .filter(([key]) => !currentKeys.has(key))
        .map(([, row]) => row);
      localStorage.setItem(STORAGE.deleted, JSON.stringify(deleted));
    } catch (error) {
      console.error("No se pudieron guardar los registros locales.", error);
      pushError("localStorage", error.message || String(error));
    }
  }

  function hasSupabaseConfig() {
    return Boolean(config.SUPABASE_URL && config.SUPABASE_ANON_KEY);
  }

  async function supabaseRequest(path, options = {}) {
    if (!hasSupabaseConfig()) throw new Error("Faltan SUPABASE_URL o SUPABASE_ANON_KEY en config.js.");
    const base = config.SUPABASE_URL.replace(/\/+$/, "");
    const response = await fetch(`${base}/rest/v1/${config.SUPABASE_TABLE}${path}`, {
      ...options,
      headers: {
        apikey: config.SUPABASE_ANON_KEY,
        Authorization: `Bearer ${config.SUPABASE_ANON_KEY}`,
        "Content-Type": "application/json",
        ...(options.headers || {})
      }
    });
    const body = await response.text();
    if (!response.ok) throw new Error(`Supabase ${response.status}: ${body || response.statusText}`);
    return body ? JSON.parse(body) : [];
  }

  async function fetchSupabaseRows() {
    const output = [];
    for (let offset = 0; ; offset += 1000) {
      const batch = await supabaseRequest("?select=fecha_salida,apartamento,apartamento_norm,persona,origen,fecha_original&order=fecha_salida.asc", {
        headers: { Range: `${offset}-${offset + 999}` }
      });
      output.push(...batch.map(fromDbRow));
      if (batch.length < 1000) break;
    }
    return output.filter((row) => row.date && row.apartment);
  }

  async function loadRecords() {
    const cachedRows = readJson(STORAGE.records, []).map(cleanRow).filter((row) => row.date && row.apartment);
    const cachedBaseline = rowsMap(readJson(STORAGE.baseline, []).map(cleanRow).filter((row) => row.date && row.apartment));
    state.baseline = cachedBaseline;
    state.importedRows = cachedRows;
    persistLocalRecords();
    if (!hasSupabaseConfig()) {
      state.source = "localStorage";
      state.serverCount = null;
      state.loading = false;
      setInteractiveLoading(false);
      refreshAllViews();
      return;
    }
    try {
      const serverRows = await fetchSupabaseRows();
      const serverMap = rowsMap(serverRows);
      const merged = new Map(serverRows.map((row) => [rowKey(row), row]));
      const locallyDeleted = rowsMap(readJson(STORAGE.deleted, []));
      locallyDeleted.forEach((_, key) => merged.delete(key));
      const localCandidates = new Map(cachedRows.map((row) => [rowKey(row), row]));
      state.importedRows.map(cleanRow).forEach((row) => localCandidates.set(rowKey(row), row));
      localCandidates.forEach((row) => {
        const key = rowKey(row);
        const wasModifiedLocally = !cachedBaseline.has(key) || !rowsEqual(row, cachedBaseline.get(key));
        if (wasModifiedLocally && !serverMap.has(key)) merged.set(key, row);
        else if (wasModifiedLocally && serverMap.has(key) && !rowsEqual(row, cachedBaseline.get(key))) merged.set(key, row);
      });
      state.importedRows = Array.from(merged.values());
      state.baseline = serverMap;
      state.source = "Supabase";
      state.serverCount = serverRows.length;
      state.loading = false;
      setInteractiveLoading(false);
      persistLocalRecords();
      refreshAllViews();
    } catch (error) {
      console.error("No se pudo cargar el registro de Supabase; se usará la caché local.", error);
      pushError("Supabase", error.message || String(error));
      state.source = "localStorage (sin conexión)";
      state.serverCount = null;
      state.loading = false;
      setInteractiveLoading(false);
      persistLocalRecords();
      refreshAllViews();
    }
  }

  async function upsertSupabaseRows(rows) {
    if (!rows.length) return [];
    const payload = toDbRows(rows);
    if (!payload.length) return [];
    const query = "?on_conflict=fecha_salida,apartamento_norm";
    return supabaseRequest(query, {
      method: "POST",
      headers: { Prefer: "resolution=merge-duplicates,return=representation" },
      body: JSON.stringify(payload)
    });
  }

  async function deleteSupabaseRow(row) {
    const query = `?fecha_salida=eq.${encodeURIComponent(normalizeDate(row.date))}&apartamento_norm=eq.${encodeURIComponent(normalized(row.apartment).replace(/\s+/g, " "))}`;
    await supabaseRequest(query, { method: "DELETE", headers: { Prefer: "return=minimal" } });
  }

  async function saveChangesToRegister() {
    const status = $("#save-status");
    const current = rowsMap(state.importedRows);
    const deletions = Array.from(state.baseline.entries()).filter(([key]) => !current.has(key));
    const upserts = Array.from(current.entries())
      .filter(([key, row]) => !state.baseline.has(key) || !rowsEqual(row, state.baseline.get(key)))
      .map(([, row]) => row);

    if (!hasSupabaseConfig()) {
      persistLocalRecords();
      status.textContent = `${upserts.length} alta(s)/cambio(s) y ${deletions.length} baja(s) guardados localmente. Configura Supabase para sincronizar en la nube.`;
      status.classList.remove("is-error");
      refreshDiagnostics();
      return;
    }
    if (!upserts.length && !deletions.length) {
      status.textContent = "No hay cambios nuevos que guardar.";
      status.classList.remove("is-error");
      return;
    }
    try {
      for (const [, row] of deletions) await deleteSupabaseRow(row);
      await upsertSupabaseRows(upserts);
      state.baseline = current;
      state.source = "Supabase";
      state.serverCount = Math.max(0, (state.serverCount || 0) - deletions.length + upserts.length);
      persistLocalRecords();
      status.textContent = `${upserts.length} alta(s)/cambio(s) y ${deletions.length} baja(s) sincronizados sin duplicados.`;
      status.classList.remove("is-error");
      refreshAllViews();
    } catch (error) {
      console.error("Falló la sincronización incremental con Supabase.", error);
      pushError("Supabase", error.message || String(error));
      state.source = "localStorage (pendiente de sincronizar)";
      persistLocalRecords();
      status.textContent = `La sincronización falló; los cambios permanecen en la caché local. ${error.message || ""}`;
      status.classList.add("is-error");
      refreshDiagnostics();
    }
  }

  function pushError(source, message) {
    state.errors.push({ time: new Date().toISOString(), source, message: String(message).slice(0, 500) });
    state.errors = state.errors.slice(-30);
    try {
      localStorage.setItem(STORAGE.errors, JSON.stringify(state.errors));
    } catch (error) {
      console.warn("No se pudo guardar el historial de errores.", error);
    }
    refreshDiagnostics();
  }

  function refreshAllViews() {
    renderCards();
    refreshPostponeOptions();
    renderRegister();
    refreshDiagnostics();
  }

  function setInteractiveLoading(loading) {
    [
      "#file-input", "#import-button", "#extra-day", "#extra-apartment",
      "#extra-jc-person", "#add-extra-button", "#save-changes-button", "#postpone-cleaning",
      "#postpone-date", "#postpone-person", "#postpone-button", "#record-add",
      "#record-date", "#record-apartment", "#record-person", "#record-origin", "#record-save"
    ].forEach((selector) => {
      const element = $(selector);
      if (element) element.disabled = loading;
    });
  }

  function importRows(rows, sourceWarnings = []) {
    const result = rowsToReservations(rows);
    state.parseSummary = {
      read: result.read,
      imported: result.reservations.length,
      ignored: result.ignored,
      warnings: sourceWarnings.concat(result.issues)
    };
    try { localStorage.setItem(STORAGE.parse, JSON.stringify(state.parseSummary)); }
    catch (error) { console.warn("No se pudo guardar el resumen de importación.", error); }
    state.debug = sourceWarnings.concat(result.issues);
    if (result.reservations.length) {
      const merged = new Map(state.importedRows.map((row) => [rowKey(row), cleanRow(row)]));
      result.reservations.forEach((row) => {
        const key = rowKey(row);
        const existing = merged.get(key);
        merged.set(key, cleanRow({
          ...row,
          person: existing?.person || row.person || "",
          origin: existing?.origin === "extra" ? "extra" : "import",
          originalDate: existing?.originalDate || null
        }));
      });
      state.importedRows = Array.from(merged.values()).filter((row) => row.date);
      state.weekStart = mondayOf(result.reservations.map((row) => row.date).sort((a, b) => a - b)[0]);
      weekInput.value = dateInputValue(state.weekStart);
      updateDateDisplays();
      persistLocalRecords();
      renderCards();
      refreshPostponeOptions();
      renderRegister();
      const codeWarnings = result.issues.filter((issue) => issue.includes("código de reserva"));
      const message = `${result.reservations.length} salida(s) importada(s). ${state.debug.length ? `${state.debug.length} aviso(s); consulta «Detalles y avisos».` : "Revisa las tarjetas antes de enviar."}${codeWarnings.length ? ` ${codeWarnings.join(" ")}` : ""}`;
      setStatus(message, codeWarnings.length > 0);
      return result.reservations.map((row) => merged.get(rowKey(row))).filter(Boolean);
    } else {
      renderCards();
      const detail = result.issues.join(" ") || "No se encontraron filas con fecha de salida y apartamento.";
      pushError("Importación", detail);
      setStatus(`No se pudo importar ninguna salida: ${detail}`, true);
      return [];
    }
  }

  function setStatus(message, isError = false) {
    const status = $("#import-status");
    status.textContent = message;
    status.classList.toggle("is-error", isError);
  }

  async function loadFile(file) {
    if (!file) return;
    let xlsDiagnostic = null;
    try {
      const extension = file.name.split(".").pop().toLowerCase();
      if (!["csv", "xlsx", "xls"].includes(extension)) {
        throw new Error("Selecciona un archivo CSV o Excel (.csv, .xlsx, .xls).");
      }
      const { rows, warnings } = await readImportFile(file, extension);
      if (extension === "xls") xlsDiagnostic = logXlsImportDiagnostics(rows, file.name);
      const importedRows = importRows(rows, warnings);
      if (!importedRows.length && warnings.length) {
        throw new Error(`${warnings.join(" ")} ${$("#import-status").textContent}`);
      }
      if (importedRows.length) await saveImportedRows(importedRows);
      if (xlsDiagnostic) {
        state.debug = state.debug.concat(xlsDiagnostic);
        pushError("Importación .xls", xlsDiagnostic);
        setStatus(xlsDiagnostic, true);
      }
    } catch (error) {
      console.error("Error al leer el archivo de reservas.", error);
      const details = `${error.name || "Error"}: ${error.message || String(error)}${xlsDiagnostic ? ` ${xlsDiagnostic}` : ""}`;
      state.debug = [details];
      renderCards();
      pushError("Importación", details);
      setStatus(`Error al importar ${file.name}: ${details}`, true);
    } finally {
      $("#file-input").value = "";
    }
  }

  async function saveImportedRows(rows) {
    persistLocalRecords();
    const changedRows = rows.filter((row) => {
      const key = rowKey(row);
      return !state.baseline.has(key) || !rowsEqual(row, state.baseline.get(key));
    });
    if (!hasSupabaseConfig()) {
      setStatus(`${rows.length} limpieza(s) guardadas en el borrador local. Configura Supabase para sincronizar en la nube.`);
      return;
    }
    if (!changedRows.length) {
      setStatus("Importación revisada: no hay limpiezas nuevas o modificadas que sincronizar.");
      return;
    }
    try {
      const newRowsCount = changedRows.filter((row) => !state.baseline.has(rowKey(row))).length;
      await upsertSupabaseRows(changedRows);
      changedRows.forEach((row) => state.baseline.set(rowKey(row), serializeRow(row)));
      state.source = "Supabase";
      state.serverCount = (state.serverCount || 0) + newRowsCount;
      persistLocalRecords();
      refreshAllViews();
      setStatus(`${changedRows.length} limpieza(s) nuevas o modificadas sincronizadas con Supabase.`);
    } catch (error) {
      console.error("No se pudieron sincronizar las limpiezas importadas con Supabase.", error);
      pushError("Supabase", error.message || String(error));
      state.source = "localStorage (pendiente de sincronizar)";
      persistLocalRecords();
      setStatus(`Importación guardada en el borrador local; Supabase no está disponible. ${error.message || ""}`, true);
    }
  }

  function populateApartmentSelect(select) {
    select.replaceChildren();
    config.apartments.forEach((apartment) => {
      const option = document.createElement("option");
      option.value = apartment;
      option.textContent = apartment;
      select.append(option);
    });
  }

  function refreshExtraDays() {
    const select = $("#extra-day");
    const current = select.value;
    select.replaceChildren();
    WEEKDAYS.forEach((weekday, index) => {
      const date = new Date(state.weekStart);
      date.setDate(date.getDate() + index);
      const option = document.createElement("option");
      option.value = dateInputValue(date);
      option.textContent = formatWeekdayDate(date);
      select.append(option);
    });
    if (Array.from(select.options).some((option) => option.value === current)) select.value = current;
  }

  function refreshPostponeOptions() {
    const select = $("#postpone-cleaning");
    if (!select) return;
    const previous = select.value;
    const monthStart = new Date(new Date().getFullYear(), new Date().getMonth(), 1);
    const monthEnd = new Date(new Date().getFullYear(), new Date().getMonth() + 1, 0);
    const currentWeekEnd = endOfWeek(state.weekStart);
    const eligible = state.importedRows
      .map(cleanRow)
      .filter((row) => row.date && (
        (row.date >= state.weekStart && row.date <= currentWeekEnd) ||
        (row.date >= monthStart && row.date <= monthEnd)
      ))
      .sort((a, b) => a.date - b.date || a.apartment.localeCompare(b.apartment, "es"));
    select.replaceChildren();
    eligible.forEach((row) => {
      const option = document.createElement("option");
      option.value = rowKey(row);
      option.textContent = `${formatDateEuropean(row.date)} · ${row.apartment} · ${assignedPersonForRow(row)}`;
      select.append(option);
    });
    if (eligible.some((row) => rowKey(row) === previous)) select.value = previous;
    if (!eligible.length) {
      const option = document.createElement("option");
      option.value = "";
      option.textContent = "No hay limpiezas esta semana o este mes";
      select.append(option);
    }
    updatePostponeDate();
    refreshPostponePersonOptions();
  }

  function assignedPersonForRow(row) {
    if (row.origin === "pospuesta" && row.person === UNASSIGNED_PERSON) return UNASSIGNED_PERSON;
    const reassigned = reassignmentFor(row);
    if (reassigned) return reassigned;
    if (row.person && (row.origin === "pospuesta" || row.origin === "manual")) return row.person;
    if (!isSharedCleaningApartment(row.apartment)) return config.assignments[row.apartment] || row.person || "Sin asignar";
    const override = assignmentOverrideFor(readJson(STORAGE.overrides, {}), row.apartment, row.date);
    if (override) return override;
    const schedule = scheduleRowsWithoutRefresh(state.importedRows);
    const dayIndex = Math.round((row.date - state.weekStart) / 86400000);
    if (dayIndex >= 0 && dayIndex < 7) {
      return ["Sara", "Manuela"].find((person) => schedule.rowsByPerson[person][dayIndex].includes(row.apartment)) || "Sara";
    }
    return row.person || "Sara";
  }

  function scheduleRowsWithoutRefresh(rows) {
    return scheduleRows(rows);
  }

  function updatePostponeDate() {
    const selected = state.importedRows.find((row) => rowKey(row) === $("#postpone-cleaning").value);
    const current = selected ? cleanRow(selected) : null;
    const dateInput = $("#postpone-date");
    if (!current?.date) return;
    if (!dateInput.value || dateInput.dataset.sourceKey !== rowKey(current)) {
      const suggestion = new Date(current.date);
      suggestion.setDate(suggestion.getDate() + 1);
      dateInput.value = dateInputValue(suggestion);
      dateInput.dataset.sourceKey = rowKey(current);
      updateDateDisplays();
    }
  }

  function addExtraCleaning() {
    const date = parseDate($("#extra-day").value);
    const apartment = $("#extra-apartment").value;
    if (!date || !apartment) return;
    const row = { date, apartment, person: "", origin: "extra", originalDate: null };
    const key = rowKey(row);
    if (state.importedRows.some((existing) => rowKey(existing) === key)) {
      $("#extra-status").textContent = "Ya existe una limpieza de ese apartamento en esa fecha.";
      $("#extra-status").classList.add("is-error");
      return;
    }
    if (isSharedCleaningApartment(apartment) && $("#extra-jc-person").value) {
      const overrides = readJson(STORAGE.overrides, {});
      overrides[assignmentOverrideKey(apartment, date)] = $("#extra-jc-person").value;
      try {
        localStorage.setItem(STORAGE.overrides, JSON.stringify(overrides));
      } catch (error) {
        console.error("No se pudo guardar la asignación manual del alojamiento.", error);
        pushError("localStorage", error.message || String(error));
      }
    }
    state.importedRows.push(row);
    persistLocalRecords();
    renderCards();
    refreshPostponeOptions();
    renderRegister();
    $("#extra-status").classList.remove("is-error");
    $("#extra-status").textContent = `${apartment} añadida al ${formatWeekdayDate(date)}. Los mensajes se han regenerado.`;
  }

  async function updateSupabaseRow(oldRow, newRow) {
    const query = `?fecha_salida=eq.${encodeURIComponent(normalizeDate(oldRow.date))}&apartamento_norm=eq.${encodeURIComponent(normalized(oldRow.apartment).replace(/\s+/g, " "))}`;
    const payload = toDbRows([newRow]);
    if (!payload.length) throw new Error("No se puede actualizar una limpieza sin fecha de salida válida.");
    const rows = await supabaseRequest(query, {
      method: "PATCH",
      headers: { Prefer: "return=representation" },
      body: JSON.stringify(payload[0])
    });
    if (!rows.length) throw new Error("Supabase no encontró el registro que se iba a posponer.");
  }

  async function postponeCleaning() {
    const oldKey = $("#postpone-cleaning").value;
    const source = state.importedRows.find((row) => rowKey(row) === oldKey);
    const nextDate = parseDate($("#postpone-date").value);
    const status = $("#postpone-status");
    const selectedPerson = $("#postpone-person").value;
    if (!source || !nextDate) {
      status.textContent = "Selecciona la limpieza y una nueva fecha válida.";
      status.classList.add("is-error");
      return;
    }
    const oldRow = cleanRow(source);
    const newRow = {
      ...oldRow,
      date: nextDate,
      person: selectedPerson === "none" ? UNASSIGNED_PERSON : (selectedPerson || assignedPersonForRow(oldRow)),
      origin: "pospuesta",
      originalDate: oldRow.originalDate || normalizeDate(oldRow.date)
    };
    const newKey = rowKey(newRow);
    if (newKey === oldKey) {
      status.textContent = "La nueva fecha debe ser distinta de la fecha actual.";
      status.classList.add("is-error");
      return;
    }
    if (state.importedRows.some((row) => rowKey(row) === newKey && rowKey(row) !== oldKey)) {
      status.textContent = "Ya existe una limpieza de ese apartamento en la nueva fecha.";
      status.classList.add("is-error");
      return;
    }
    moveReassignment(oldRow, newRow);
    if (selectedPerson === "none") removeReassignment(newRow);
    const wasSaved = state.baseline.has(oldKey);
    state.importedRows = state.importedRows.filter((row) => rowKey(row) !== oldKey);
    state.importedRows.push(newRow);
    let remoteUpdated = false;
    if (wasSaved && hasSupabaseConfig()) {
      try {
        await updateSupabaseRow(oldRow, newRow);
        state.baseline.delete(oldKey);
        state.baseline.set(newKey, serializeRow(newRow));
        state.source = "Supabase";
        remoteUpdated = true;
      } catch (error) {
        console.error("No se pudo actualizar la limpieza pospuesta en Supabase.", error);
        pushError("Supabase", error.message || String(error));
        state.source = "localStorage (pendiente de sincronizar)";
      }
    }
    if (isSharedCleaningApartment(oldRow.apartment)) {
      const overrides = readJson(STORAGE.overrides, {});
      delete overrides[assignmentOverrideKey(oldRow.apartment, oldRow.date)];
      const nextOverrideKey = assignmentOverrideKey(oldRow.apartment, nextDate);
      if (selectedPerson && selectedPerson !== "none") {
        overrides[nextOverrideKey] = selectedPerson;
      } else if (selectedPerson === "none") {
        delete overrides[nextOverrideKey];
      }
      try { localStorage.setItem(STORAGE.overrides, JSON.stringify(overrides)); }
      catch (error) { console.warn("No se pudo actualizar el reparto del alojamiento.", error); }
    }
    persistLocalRecords();
    renderCards();
    refreshPostponeOptions();
    renderRegister();
    status.classList.remove("is-error");
    status.textContent = `Limpieza pospuesta al ${formatDateEuropean(nextDate)}.${wasSaved ? (remoteUpdated ? " Registro existente actualizado en Supabase." : " El cambio queda guardado localmente y pendiente de sincronizar.") : " Se ha quitado del día original; guarda los cambios para sincronizarlo."}`;
    $("#postpone-person").value = "";
  }

  function filteredRecords() {
    const from = $("#filter-from").value;
    const to = $("#filter-to").value;
    const person = $("#filter-person").value;
    return state.importedRows.map(cleanRow).filter((row) => {
      const date = normalizeDate(row.date);
      if (!date || (from && date < from) || (to && date > to)) return false;
      return !person || person === "Lavandería" || assignedPersonForRow(row) === person;
    }).sort((a, b) => a.date - b.date || a.apartment.localeCompare(b.apartment, "es"));
  }

  function renderRegister() {
    const summary = $("#register-summary");
    const body = $("#records-body");
    if (!summary || !body) return;
    const rows = filteredRecords();
    const personFilter = $("#filter-person").value;
    summary.replaceChildren();
    PEOPLE.forEach((person) => {
      const count = person === "Lavandería"
        ? rows.length
        : (personFilter === "Lavandería" ? 0 : rows.filter((row) => assignedPersonForRow(row) === person).length);
      const card = document.createElement("div");
      card.className = "summary-card";
      const name = document.createElement("span");
      name.textContent = person;
      const value = document.createElement("strong");
      value.textContent = String(count);
      card.append(name, value);
      summary.append(card);
    });
    body.replaceChildren();
    const visible = personFilter === "Lavandería" ? rows : rows;
    visible.forEach((row) => {
      const tr = document.createElement("tr");
      const dateCell = document.createElement("td");
      dateCell.textContent = formatDateEuropean(row.date);
      const apartmentCell = document.createElement("td");
      apartmentCell.textContent = row.apartment;
      const personCell = document.createElement("td");
      personCell.textContent = assignedPersonForRow(row);
      const originCell = document.createElement("td");
      originCell.append(makeOriginBadge(row));
      const actionCell = document.createElement("td");
      actionCell.className = "row-actions";
      const edit = document.createElement("button");
      edit.type = "button";
      edit.className = "small-button";
      edit.textContent = "Editar";
      edit.disabled = state.loading;
      edit.addEventListener("click", () => openRecordEditor(row));
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "small-button danger-button";
      remove.textContent = "Borrar";
      remove.disabled = state.loading;
      remove.addEventListener("click", () => deleteRecord(row));
      actionCell.append(edit, remove);
      tr.append(dateCell, apartmentCell, personCell, originCell, actionCell);
      body.append(tr);
    });
    $("#records-empty").hidden = rows.length > 0;
  }

  function makeOriginBadge(row) {
    const wrap = document.createElement("span");
    wrap.className = "origin-cell";
    if (row.origin === "extra") {
      const badge = document.createElement("span");
      badge.className = "origin-badge extra-badge";
      badge.textContent = "Extra";
      wrap.append(badge);
    } else if (row.origin === "pospuesta") {
      const badge = document.createElement("span");
      badge.className = "origin-badge postponed-badge";
      badge.textContent = "Pospuesta";
      const original = document.createElement("small");
      original.textContent = row.originalDate ? `Desde ${formatDateEuropean(row.originalDate)}` : "Fecha original no indicada";
      wrap.append(badge, original);
    } else {
      wrap.textContent = row.origin === "manual" ? "Manual" : "Reserva";
    }
    return wrap;
  }

  function openRecordEditor(row = null) {
    const editor = $("#record-editor");
    state.editingKey = row ? rowKey(row) : null;
    $("#record-editor-title").textContent = row ? "Editar limpieza" : "Añadir limpieza";
    $("#record-date").value = row ? normalizeDate(row.date) : dateInputValue(state.weekStart);
    updateDateDisplays();
    $("#record-apartment").value = row?.apartment || config.apartments[0];
    populateRecordPeople($("#record-apartment").value, row ? assignedPersonForRow(row) : "");
    $("#record-origin").value = row?.origin === "extra" || row?.origin === "pospuesta" ? row.origin : "manual";
    $("#record-status").textContent = "";
    $("#record-status").classList.remove("is-error");
    editor.hidden = false;
    editor.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }

  function populateRecordPeople(apartment, selected = "") {
    const select = $("#record-person");
    const people = isSharedCleaningApartment(apartment) ? ["Sara", "Manuela"] : ["Sara", "Manuela", "Marcela"];
    select.replaceChildren();
    people.forEach((person) => {
      const option = document.createElement("option");
      option.value = person;
      option.textContent = person;
      select.append(option);
    });
    select.value = people.includes(selected) ? selected : (config.assignments[apartment] || people[0]);
  }

  function refreshPostponePersonOptions() {
    const row = state.importedRows.find((item) => rowKey(item) === $("#postpone-cleaning").value);
    const apartment = row ? cleanRow(row).apartment : "";
    const select = $("#postpone-person");
    const previous = select.value;
    const people = isSharedCleaningApartment(apartment) ? ["Sara", "Manuela"] : ["Sara", "Manuela", "Marcela"];
    select.replaceChildren();
    const keep = document.createElement("option");
    keep.value = "";
    keep.textContent = "Mantener asignación";
    select.append(keep);
    const unassigned = document.createElement("option");
    unassigned.value = "none";
    unassigned.textContent = "Ninguna (sin asignar)";
    select.append(unassigned);
    people.forEach((person) => {
      const option = document.createElement("option");
      option.value = person;
      option.textContent = person;
      select.append(option);
    });
    select.value = previous === "none" ? "none" : (people.includes(previous) ? previous : "");
  }

  function saveEditedRecord() {
    const date = parseDate($("#record-date").value);
    const apartment = $("#record-apartment").value;
    const person = $("#record-person").value;
    const origin = $("#record-origin").value;
    const status = $("#record-status");
    if (!date || !apartment || !person) {
      status.textContent = "Completa la fecha, el apartamento y la limpiadora.";
      status.classList.add("is-error");
      return;
    }
    const existingIndex = state.importedRows.findIndex((row) => rowKey(row) === state.editingKey);
    const previous = existingIndex >= 0 ? cleanRow(state.importedRows[existingIndex]) : null;
    const updated = {
      date,
      apartment,
      person,
      origin,
      originalDate: origin === "pospuesta" ? (previous?.originalDate || (previous ? normalizeDate(previous.date) : null)) : null
    };
    const updatedKey = rowKey(updated);
    const collision = state.importedRows.some((row) => rowKey(row) === updatedKey && rowKey(row) !== state.editingKey);
    if (collision) {
      status.textContent = "Ya existe una limpieza del mismo apartamento en esa fecha.";
      status.classList.add("is-error");
      return;
    }
    if (previous) moveReassignment(previous, updated);
    state.importedRows = state.importedRows.filter((row) => rowKey(row) !== state.editingKey);
    state.importedRows.push(updated);
    persistLocalRecords();
    $("#record-editor").hidden = true;
    refreshAllViews();
  }

  function deleteRecord(row) {
    if (!window.confirm(`¿Borrar la limpieza de ${row.apartment} del ${formatDateEuropean(row.date)}?`)) return;
    const key = rowKey(row);
    removeReassignment(row);
    state.importedRows = state.importedRows.filter((item) => rowKey(item) !== key);
    persistLocalRecords();
    refreshAllViews();
  }

  function setMonthFilter(monthOffset) {
    const now = new Date();
    const first = new Date(now.getFullYear(), now.getMonth() + monthOffset, 1);
    const last = new Date(now.getFullYear(), now.getMonth() + monthOffset + 1, 0);
    $("#filter-from").value = dateInputValue(first);
    $("#filter-to").value = dateInputValue(last);
    updateDateDisplays();
    renderRegister();
  }

  function exportFilteredCsv() {
    const rows = filteredRecords();
    const quote = (value) => `"${String(value ?? "").replace(/"/g, '""')}"`;
    const csvRows = [["Fecha", "Apartamento", "Apartamento normalizado", "Limpiadora", "Origen", "Fecha original"]];
    rows.forEach((row) => csvRows.push([
      formatDateEuropean(row.date), row.apartment, normalized(row.apartment).replace(/\s+/g, " "),
      assignedPersonForRow(row), row.origin, row.originalDate ? formatDateEuropean(row.originalDate) : ""
    ]));
    const csv = `\uFEFF${csvRows.map((row) => row.map(quote).join(";")).join("\r\n")}`;
    const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = "registro-limpiezas.csv";
    link.click();
    URL.revokeObjectURL(url);
  }

  function refreshDiagnostics() {
    const container = $("#diagnostics-content");
    if (!container) return;
    container.replaceChildren();
    const lines = [
      `Origen de datos: ${state.source}${state.loading ? " (cargando…)" : ""}`,
      `Registros en memoria: ${state.importedRows.length} · localStorage: ${readJson(STORAGE.records, []).length} · Supabase: ${state.serverCount == null ? "no conectado" : state.serverCount}`,
      `Último parseo: ${state.parseSummary.read} filas leídas, ${state.parseSummary.imported} importadas, ${state.parseSummary.ignored} ignoradas.`,
      `Avisos de parseo: ${state.parseSummary.warnings.length ? state.parseSummary.warnings.join(" | ") : "ninguno"}`,
      `Últimos errores: ${state.errors.length ? state.errors.slice(-5).map((error) => `${formatTimestampEuropean(error.time)} [${error.source}] ${error.message}`).join(" | ") : "ninguno"}`
    ];
    const schedule = scheduleRowsWithoutRefresh(state.importedRows);
    PEOPLE.forEach((person) => {
      const phone = getPhone(person);
      const message = formatMessage(schedule.weekDates, schedule.rowsByPerson[person]);
      lines.push(`wa.me ${person}: ${phone ? `https://wa.me/${phone}?text=${encodeURIComponent(message)}` : "sin teléfono configurado"}`);
    });
    lines.forEach((text) => {
      const line = document.createElement("p");
      line.textContent = text;
      container.append(line);
    });
  }

  async function testSupabaseConnection() {
    const status = $("#diagnostics-status");
    try {
      const rows = await fetchSupabaseRows();
      state.serverCount = rows.length;
      state.source = "Supabase";
      status.classList.remove("is-error");
      status.textContent = `Conexión correcta. ${rows.length} registro(s) consultados.`;
    } catch (error) {
      console.error("Falló la prueba de conexión a Supabase.", error);
      pushError("Supabase", error.message || String(error));
      status.classList.add("is-error");
      status.textContent = `No se pudo conectar: ${error.message || "error de red o configuración"}`;
    }
    refreshDiagnostics();
  }

  async function copyDiagnosticsLog() {
    const lines = Array.from($("#diagnostics-content").querySelectorAll("p")).map((item) => item.textContent);
    try {
      await navigator.clipboard.writeText(lines.join("\n"));
      $("#diagnostics-status").classList.remove("is-error");
      $("#diagnostics-status").textContent = "Log copiado.";
    } catch (error) {
      console.error("No se pudo copiar el diagnóstico.", error);
      $("#diagnostics-status").classList.add("is-error");
      $("#diagnostics-status").textContent = "No se pudo copiar el log en este navegador.";
    }
  }

  async function clearLocalCache() {
    if (!window.confirm("Se borrará la caché y los ajustes locales de este navegador. La base de datos de Supabase no se modificará. ¿Continuar?")) return;
    Object.values(STORAGE).forEach((key) => localStorage.removeItem(key));
    state.importedRows = [];
    state.baseline = new Map();
    state.errors = [];
    state.source = "localStorage";
    state.serverCount = null;
    state.loading = false;
    state.parseSummary = { read: 0, imported: 0, ignored: 0, warnings: [] };
    localStorage.removeItem(STORAGE.parse);
    $("#laundry-phone").value = config.phones.Lavandería;
    $("#diagnostics-status").classList.remove("is-error");
    $("#diagnostics-status").textContent = "Caché local limpiada; la base de datos no se ha modificado.";
    if (hasSupabaseConfig()) await loadRecords();
    else refreshAllViews();
  }

  function activateTab(tabName) {
    const views = {
      week: "#week-view",
      postpone: "#postpone-view",
      register: "#register-view",
      settings: "#settings-view"
    };
    document.querySelectorAll(".tab").forEach((tab) => {
      const active = tab.dataset.tab === tabName;
      tab.classList.toggle("is-active", active);
      tab.setAttribute("aria-selected", String(active));
    });
    Object.entries(views).forEach(([name, selector]) => {
      const view = $(selector);
      view.hidden = name !== tabName;
      view.classList.toggle("is-active", name === tabName);
    });
    if (tabName === "register") renderRegister();
    if (tabName === "postpone") refreshPostponeOptions();
    refreshDiagnostics();
  }

  function renderAssignmentSummary() {
    const root = $("#assignment-summary");
    root.replaceChildren();
    ["Manuela", "Marcela", "Sara"].forEach((person) => {
      const group = document.createElement("div");
      const title = document.createElement("strong");
      title.textContent = person;
      const apartments = Object.entries(config.assignments).filter(([, owner]) => owner === person).map(([apartment]) => apartment);
      const list = document.createElement("span");
      list.textContent = apartments.join(" · ");
      group.append(title, list);
      root.append(group);
    });
  }

  function saveSettings() {
    const phone = $("#laundry-phone").value.trim().replace(/\D/g, "");
    if (phone && !/^\d{8,15}$/.test(phone)) {
      $("#settings-status").textContent = "Introduce un teléfono válido con prefijo de país (entre 8 y 15 cifras).";
      $("#settings-status").classList.add("is-error");
      return;
    }
    try {
      localStorage.setItem(STORAGE.phones, JSON.stringify({ ...readJson(STORAGE.phones, {}), Lavandería: phone }));
      $("#settings-status").classList.remove("is-error");
      $("#settings-status").textContent = "Ajustes guardados en este dispositivo.";
      renderCards();
    } catch (error) {
      console.error("No se pudieron guardar los ajustes.", error);
      $("#settings-status").textContent = "No se pudieron guardar los ajustes en este dispositivo.";
      $("#settings-status").classList.add("is-error");
    }
  }

  window.addEventListener("error", (event) => {
    pushError("window.onerror", event.message || event.error?.message || "Error JavaScript");
  });
  window.addEventListener("unhandledrejection", (event) => {
    pushError("unhandledrejection", event.reason?.message || String(event.reason || "Rechazo no gestionado"));
  });

  $("#file-input").addEventListener("change", (event) => loadFile(event.target.files[0]));
  $("#import-button").addEventListener("click", () => $("#file-input").click());
  weekInput.addEventListener("change", () => {
    const selected = parseDate(weekInput.value);
    if (!selected) return;
    state.weekStart = mondayOf(selected);
    weekInput.value = dateInputValue(state.weekStart);
    updateDateDisplays();
    refreshExtraDays();
    renderCards();
    refreshPostponeOptions();
    renderRegister();
  });
  document.querySelectorAll(".tab").forEach((tab) => tab.addEventListener("click", () => activateTab(tab.dataset.tab)));
  $("#settings-shortcut").addEventListener("click", () => activateTab("settings"));
  $("#laundry-phone").value = getPhone("Lavandería");
  $("#save-settings").addEventListener("click", saveSettings);
  $("#copy-all-button").addEventListener("click", async () => {
    const schedule = scheduleRows(state.importedRows);
    const combined = PEOPLE.map((person) => `${person}\n${formatMessage(schedule.weekDates, schedule.rowsByPerson[person])}`).join("\n\n--------------------\n\n");
    try {
      await navigator.clipboard.writeText(combined);
      $("#copy-all-button").textContent = "¡Copiado!";
      window.setTimeout(() => { $("#copy-all-button").textContent = "Copiar todos"; }, 1600);
    } catch (error) {
      console.error("No se pudieron copiar todos los mensajes.", error);
      setStatus("No se pudieron copiar todos los mensajes.", true);
    }
  });
  $("#extra-apartment").addEventListener("change", () => {
    $("#extra-jc-wrap").hidden = !isSharedCleaningApartment($("#extra-apartment").value);
  });
  $("#add-extra-button").addEventListener("click", addExtraCleaning);
  $("#save-changes-button").addEventListener("click", saveChangesToRegister);
  $("#postpone-cleaning").addEventListener("change", () => {
    $("#postpone-date").dataset.sourceKey = "";
    updatePostponeDate();
    refreshPostponePersonOptions();
  });
  ["week-start", "postpone-date", "filter-from", "filter-to", "record-date"].forEach((id) => {
    $(`#${id}`).addEventListener("input", updateDateDisplays);
    $(`#${id}`).addEventListener("change", updateDateDisplays);
  });
  $("#postpone-button").addEventListener("click", postponeCleaning);
  ["filter-from", "filter-to", "filter-person"].forEach((id) => $(`#${id}`).addEventListener("change", renderRegister));
  $("#filter-this-month").addEventListener("click", () => setMonthFilter(0));
  $("#filter-last-month").addEventListener("click", () => setMonthFilter(-1));
  $("#clear-record-dates").addEventListener("click", () => {
    $("#filter-from").value = "";
    $("#filter-to").value = "";
    updateDateDisplays();
    renderRegister();
  });
  $("#export-csv").addEventListener("click", exportFilteredCsv);
  $("#record-add").addEventListener("click", () => openRecordEditor());
  $("#record-save").addEventListener("click", saveEditedRecord);
  $("#record-cancel").addEventListener("click", () => { $("#record-editor").hidden = true; });
  $("#record-apartment").addEventListener("change", () => {
    populateRecordPeople($("#record-apartment").value);
  });
  $("#test-supabase").addEventListener("click", testSupabaseConnection);
  $("#copy-log").addEventListener("click", copyDiagnosticsLog);
  $("#clear-local").addEventListener("click", clearLocalCache);

  weekInput.value = dateInputValue(state.weekStart);
  setInteractiveLoading(true);
  refreshExtraDays();
  populateApartmentSelect($("#extra-apartment"));
  populateApartmentSelect($("#record-apartment"));
  populateRecordPeople(config.apartments[0]);
  const now = new Date();
  $("#filter-from").value = dateInputValue(new Date(now.getFullYear(), now.getMonth(), 1));
  $("#filter-to").value = dateInputValue(new Date(now.getFullYear(), now.getMonth() + 1, 0));
  $("#record-date").value = dateInputValue(now);
  updateDateDisplays();
  renderAssignmentSummary();
  renderCards();
  refreshPostponeOptions();
  renderRegister();
  refreshDiagnostics();
  loadRecords();
})();
