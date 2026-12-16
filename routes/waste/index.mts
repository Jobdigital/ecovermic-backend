import { Router } from "express";
import type { DatabaseSync } from "node:sqlite";
import { verifyToken } from "#Application/auth";

type ComposterShape = "rectangle" | "square" | "circle";

const SECTORS_BY_SHAPE: Record<ComposterShape, number> = {
    rectangle: 6,
    square: 4,
    circle: 4,
};
const MAX_CATEGORIES = 20;
const MAX_CATEGORY_LENGTH = 80;
const MAX_NOTE_LENGTH = 300;
const MAX_DATE_LENGTH = 64;

type FieldError = { code: string; message: string };
type FieldErrors = Record<string, FieldError>;

type SettingsRow = { shape: ComposterShape; liters: number | null };
type WasteRow = {
    id: number;
    categories: string;
    grams: number;
    measured: number;
    recorded_at: string;
    note: string;
    shape: ComposterShape;
    sectors: string;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);

const isShape = (value: unknown): value is ComposterShape =>
    typeof value === "string" && Object.hasOwn(SECTORS_BY_SHAPE, value);

const errorResponse = (code: string, message: string) => ({ error: { code, message } });

const validationError = (fields: FieldErrors) => ({
    error: { code: "VALIDATION_ERROR", message: "Datos inválidos", fields },
});

function isValidIsoDate(value: string): boolean {
    if (value.length === 0 || value.length > MAX_DATE_LENGTH) return false;
    const match = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/.exec(value);
    if (!match) return false;
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    if (month < 1 || month > 12 || day < 1) return false;
    const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
    const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
    if (day > daysInMonth) return false;
    if (match[4] !== undefined) {
        const hour = Number(match[4]);
        const minute = Number(match[5]);
        const second = match[6] === undefined ? 0 : Number(match[6]);
        if (hour > 23 || minute > 59 || second > 59) return false;
    }
    return !Number.isNaN(Date.parse(value));
}

function serializeRecord(row: WasteRow) {
    return {
        id: row.id,
        categories: JSON.parse(row.categories) as string[],
        grams: row.grams,
        measured: Boolean(row.measured),
        date: row.recorded_at,
        note: row.note,
        shape: row.shape,
        sectors: JSON.parse(row.sectors) as number[],
    };
}

export function createWasteRouter(database: DatabaseSync) {
    const router = Router();

    database.exec(`
        CREATE TABLE IF NOT EXISTS composter_settings (
            user_id INTEGER PRIMARY KEY REFERENCES users(id),
            shape TEXT NOT NULL,
            liters REAL,
            updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE IF NOT EXISTS waste_records (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER NOT NULL REFERENCES users(id),
            categories TEXT NOT NULL,
            grams REAL NOT NULL,
            measured INTEGER NOT NULL,
            recorded_at TEXT NOT NULL,
            note TEXT NOT NULL,
            shape TEXT NOT NULL,
            sectors TEXT NOT NULL,
            created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
        CREATE INDEX IF NOT EXISTS waste_records_user_id ON waste_records(user_id, id DESC);
    `);

    router.use((req, res, next) => {
        const match = /^Bearer ([^\s]+)$/i.exec(req.get("authorization") ?? "");
        const session = match ? verifyToken(match[1]) : null;
        if (!session || !database.prepare("SELECT 1 FROM users WHERE id = ? AND email_verified = 1").get(session.sub)) {
            res.status(401).json(errorResponse("UNAUTHORIZED", "Inicia sesión nuevamente"));
            return;
        }
        res.locals.userId = session.sub;
        next();
    });

    router.get("/settings", (_req, res, next) => {
        try {
            const row = database.prepare(
                "SELECT shape, liters FROM composter_settings WHERE user_id = ?",
            ).get(res.locals.userId) as SettingsRow | undefined;
            res.json({ settings: row ?? null });
        } catch (error) {
            next(error);
        }
    });

    router.put("/settings", (req, res, next) => {
        try {
            if (!isRecord(req.body)) {
                res.status(400).json(errorResponse("INVALID_BODY", "Se espera la forma de la compostera"));
                return;
            }
            const { shape, liters } = req.body;
            const fields: FieldErrors = {};
            if (!isShape(shape)) {
                fields.shape = {
                    code: "SHAPE_INVALID",
                    message: "La forma debe ser rectangle, square o circle",
                };
            }
            if (liters !== undefined && liters !== null &&
                (typeof liters !== "number" || !Number.isFinite(liters) || liters <= 0)) {
                fields.liters = {
                    code: "LITERS_INVALID",
                    message: "La capacidad debe ser un número mayor que cero",
                };
            }
            if (Object.keys(fields).length > 0) {
                res.status(400).json(validationError(fields));
                return;
            }

            const current = database.prepare(
                "SELECT liters FROM composter_settings WHERE user_id = ?",
            ).get(res.locals.userId) as { liters: number | null } | undefined;
            const capacity = typeof liters === "number" ? liters : current?.liters ?? null;
            const selectedShape = shape as ComposterShape;
            database.prepare(`
                INSERT INTO composter_settings (user_id, shape, liters)
                VALUES (?, ?, ?)
                ON CONFLICT(user_id) DO UPDATE SET
                    shape = excluded.shape,
                    liters = excluded.liters,
                    updated_at = CURRENT_TIMESTAMP
            `).run(res.locals.userId, selectedShape, capacity);
            res.json({ settings: { shape: selectedShape, liters: capacity } });
        } catch (error) {
            next(error);
        }
    });

    router.get("/records", (_req, res, next) => {
        try {
            const rows = database.prepare(`
                SELECT id, categories, grams, measured, recorded_at, note, shape, sectors
                FROM waste_records
                WHERE user_id = ?
                ORDER BY id DESC
            `).all(res.locals.userId) as unknown as WasteRow[];
            res.json({ records: rows.map(serializeRecord) });
        } catch (error) {
            next(error);
        }
    });

    router.post("/records", (req, res, next) => {
        try {
            if (!isRecord(req.body)) {
                res.status(400).json(errorResponse("INVALID_BODY", "Se espera un registro de residuos válido"));
                return;
            }
            const { categories, grams, measured, date, note, shape, sectors } = req.body;
            const fields: FieldErrors = {};

            let parsedCategories: string[] = [];
            if (!Array.isArray(categories) || categories.length === 0 || categories.length > MAX_CATEGORIES) {
                fields.categories = {
                    code: "CATEGORIES_INVALID",
                    message: "Selecciona al menos una categoría válida",
                };
            } else {
                const cleaned: string[] = [];
                let valid = true;
                for (const item of categories) {
                    if (typeof item !== "string") {
                        valid = false;
                        break;
                    }
                    const value = item.trim();
                    if (value.length === 0 || value.length > MAX_CATEGORY_LENGTH) {
                        valid = false;
                        break;
                    }
                    cleaned.push(value);
                }
                if (!valid) {
                    fields.categories = {
                        code: "CATEGORIES_INVALID",
                        message: "Selecciona al menos una categoría válida",
                    };
                } else {
                    parsedCategories = [...new Set(cleaned)];
                }
            }

            if (typeof grams !== "number" || !Number.isFinite(grams) || grams <= 0) {
                fields.grams = { code: "GRAMS_INVALID", message: "El peso debe ser un número mayor que cero" };
            }
            if (typeof measured !== "boolean") {
                fields.measured = { code: "MEASURED_INVALID", message: "El método de medición debe ser booleano" };
            }
            if (typeof date !== "string" || !isValidIsoDate(date)) {
                fields.date = { code: "DATE_INVALID", message: "La fecha debe ser una fecha ISO 8601 válida" };
            }
            let parsedNote = "";
            if (note !== undefined) {
                if (typeof note !== "string" || note.length > MAX_NOTE_LENGTH) {
                    fields.note = {
                        code: "NOTE_INVALID",
                        message: `La nota no puede superar los ${MAX_NOTE_LENGTH} caracteres`,
                    };
                } else {
                    parsedNote = note.trim();
                }
            }
            const shapeValid = isShape(shape);
            if (!shapeValid) {
                fields.shape = {
                    code: "SHAPE_INVALID",
                    message: "La forma debe ser rectangle, square o circle",
                };
            }
            let parsedSectors: number[] = [];
            if (!Array.isArray(sectors) || sectors.length === 0 ||
                !sectors.every(value => typeof value === "number" && Number.isInteger(value) &&
                    value >= 1 && (!shapeValid || value <= SECTORS_BY_SHAPE[shape]))) {
                fields.sectors = {
                    code: "SECTORS_INVALID",
                    message: "Selecciona al menos un sector válido para la forma de la compostera",
                };
            } else {
                parsedSectors = [...new Set(sectors as number[])].sort((a, b) => a - b);
            }

            if (Object.keys(fields).length > 0) {
                res.status(400).json(validationError(fields));
                return;
            }

            const recordShape = shape as ComposterShape;
            const result = database.prepare(`
                INSERT INTO waste_records
                    (user_id, categories, grams, measured, recorded_at, note, shape, sectors)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            `).run(
                res.locals.userId,
                JSON.stringify(parsedCategories),
                grams as number,
                measured ? 1 : 0,
                date as string,
                parsedNote,
                recordShape,
                JSON.stringify(parsedSectors),
            );
            res.status(201).json({
                record: {
                    id: Number(result.lastInsertRowid),
                    categories: parsedCategories,
                    grams,
                    measured,
                    date,
                    note: parsedNote,
                    shape: recordShape,
                    sectors: parsedSectors,
                },
            });
        } catch (error) {
            next(error);
        }
    });

    return router;
}
