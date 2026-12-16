import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import express from "express";
import { signToken } from "#Application/auth";
import { createWasteRouter } from "./index.mts";

test("waste settings and records require a verified authenticated account", async () => {
    const database = new DatabaseSync(":memory:");
    database.exec("CREATE TABLE users (id INTEGER PRIMARY KEY, email_verified INTEGER NOT NULL); INSERT INTO users VALUES (1, 1), (2, 1), (3, 0)");
    const app = express();
    app.use(express.json());
    app.use("/waste", createWasteRouter(database));
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing test address");
    const base = `http://127.0.0.1:${address.port}`;
    const request = (path: string, options: RequestInit = {}, token?: string) =>
        fetch(`${base}${path}`, {
            ...options,
            headers: {
                ...(options.body ? { "content-type": "application/json" } : {}),
                ...(token ? { authorization: `Bearer ${token}` } : {}),
                ...options.headers,
            },
        });
    try {
        assert.equal((await request("/waste/settings")).status, 401);
        assert.equal((await request("/waste/settings", {}, "invalid")).status, 401);
        assert.equal((await request("/waste/settings", {}, signToken(3))).status, 401);
        assert.equal((await request("/waste/records", {}, signToken(3))).status, 401);
        const authorized = await request("/waste/settings", {}, signToken(1));
        assert.equal(authorized.status, 200);
        assert.deepEqual(await authorized.json(), { settings: null });
    } finally {
        await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
        database.close();
    }
});

test("composter settings persist per account and keep capacity when changing shape", async () => {
    const database = new DatabaseSync(":memory:");
    database.exec("CREATE TABLE users (id INTEGER PRIMARY KEY, email_verified INTEGER NOT NULL); INSERT INTO users VALUES (1, 1), (2, 1)");
    const app = express();
    app.use(express.json());
    app.use("/waste", createWasteRouter(database));
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing test address");
    const base = `http://127.0.0.1:${address.port}`;
    const settings = (token: string, body?: unknown, method = "PUT") =>
        fetch(`${base}/waste/settings`, {
            method,
            headers: {
                authorization: `Bearer ${token}`,
                ...(body !== undefined ? { "content-type": "application/json" } : {}),
            },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
    try {
        const first = await settings(signToken(1), { shape: "circle", liters: 40.2 });
        assert.deepEqual(await first.json(), { settings: { shape: "circle", liters: 40.2 } });

        const changedShape = await settings(signToken(1), { shape: "rectangle" });
        assert.deepEqual(await changedShape.json(), { settings: { shape: "rectangle", liters: 40.2 } });

        const explicitNull = await settings(signToken(1), { shape: "square", liters: null });
        assert.deepEqual(await explicitNull.json(), { settings: { shape: "square", liters: 40.2 } });

        const invalid = await settings(signToken(1), { shape: "hexagon", liters: 0 });
        assert.equal(invalid.status, 400);
        assert.deepEqual(await invalid.json(), {
            error: {
                code: "VALIDATION_ERROR",
                message: "Datos inválidos",
                fields: {
                    shape: { code: "SHAPE_INVALID", message: "La forma debe ser rectangle, square o circle" },
                    liters: { code: "LITERS_INVALID", message: "La capacidad debe ser un número mayor que cero" },
                },
            },
        });

        const otherAccount = await settings(signToken(2), undefined, "GET");
        assert.deepEqual(await otherAccount.json(), { settings: null });
    } finally {
        await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
        database.close();
    }
});

test("waste records validate, persist per account and return newest first", async () => {
    const database = new DatabaseSync(":memory:");
    database.exec("CREATE TABLE users (id INTEGER PRIMARY KEY, email_verified INTEGER NOT NULL); INSERT INTO users VALUES (1, 1), (2, 1)");
    const app = express();
    app.use(express.json());
    app.use("/waste", createWasteRouter(database));
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing test address");
    const base = `http://127.0.0.1:${address.port}`;
    const records = (token: string, body?: unknown) =>
        fetch(`${base}/waste/records`, {
            method: body === undefined ? "GET" : "POST",
            headers: {
                authorization: `Bearer ${token}`,
                ...(body !== undefined ? { "content-type": "application/json" } : {}),
            },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
    const valid = {
        categories: ["Frutas", "Café", "Frutas"],
        grams: 650.5,
        measured: true,
        date: "2026-12-15T20:10:41.123456",
        note: "  Cáscaras de banana  ",
        shape: "rectangle",
        sectors: [3, 1],
    };
    try {
        assert.deepEqual(await (await records(signToken(1))).json(), { records: [] });

        const created = await records(signToken(1), valid);
        assert.equal(created.status, 201);
        const firstRecord = await created.json();
        assert.equal(typeof firstRecord.record.id, "number");
        assert.deepEqual(firstRecord.record, {
            id: firstRecord.record.id,
            categories: ["Frutas", "Café"],
            grams: 650.5,
            measured: true,
            date: valid.date,
            note: "Cáscaras de banana",
            shape: "rectangle",
            sectors: [1, 3],
        });

        const second = await records(signToken(1), {
            categories: ["Material seco"],
            grams: 300,
            measured: false,
            date: "2026-12-15",
            note: "",
            shape: "square",
            sectors: [4],
        });
        assert.equal(second.status, 201);

        const listed = await records(signToken(1));
        assert.equal(listed.status, 200);
        const { records: history } = await listed.json();
        assert.equal(history.length, 2);
        assert.deepEqual(history[0].sectors, [4]);
        assert.deepEqual(history[1].categories, ["Frutas", "Café"]);

        const otherAccount = await records(signToken(2));
        assert.deepEqual(await otherAccount.json(), { records: [] });
    } finally {
        await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
        database.close();
    }
});

test("waste records reject invalid payloads", async () => {
    const database = new DatabaseSync(":memory:");
    database.exec("CREATE TABLE users (id INTEGER PRIMARY KEY, email_verified INTEGER NOT NULL); INSERT INTO users VALUES (1, 1)");
    const app = express();
    app.use(express.json());
    app.use("/waste", createWasteRouter(database));
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing test address");
    const base = `http://127.0.0.1:${address.port}`;
    const token = signToken(1);
    const post = (body: unknown) =>
        fetch(`${base}/waste/records`, {
            method: "POST",
            headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
            body: JSON.stringify(body),
        });
    try {
        const invalid = await post({
            categories: [],
            grams: 0,
            measured: "yes",
            date: "2026-02-30",
            note: "x".repeat(301),
            shape: "square",
            sectors: [5],
        });
        assert.equal(invalid.status, 400);
        const payload = await invalid.json();
        assert.equal(payload.error.code, "VALIDATION_ERROR");
        assert.deepEqual(Object.keys(payload.error.fields).sort(), [
            "categories", "date", "grams", "measured", "note", "sectors",
        ]);

        const missingShape = await post({
            categories: ["Frutas"],
            grams: 100,
            measured: true,
            date: "2026-12-15",
            shape: "hexagon",
            sectors: [1],
        });
        assert.equal(missingShape.status, 400);
        assert.equal((await missingShape.json()).error.fields.shape.code, "SHAPE_INVALID");

        const nonObject = await fetch(`${base}/waste/records`, {
            method: "POST",
            headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
            body: "[]",
        });
        assert.equal(nonObject.status, 400);
        assert.equal((await nonObject.json()).error.code, "INVALID_BODY");
    } finally {
        await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
        database.close();
    }
});
