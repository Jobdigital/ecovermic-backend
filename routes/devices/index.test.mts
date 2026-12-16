import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import express from "express";
import { signToken } from "#Application/auth";
import { createDevicesRouter } from "./index.mts";

test("development claims require authentication and remain exclusive and idempotent", async () => {
    const original = process.env.DEV_DEVICE_LINKING;
    const database = new DatabaseSync(":memory:");
    database.exec("CREATE TABLE users (id INTEGER PRIMARY KEY, email_verified INTEGER NOT NULL); INSERT INTO users VALUES (1, 1), (2, 1), (3, 0)");
    const app = express();
    app.use(express.json());
    app.use("/devices", createDevicesRouter(database));
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing test address");
    const base = `http://127.0.0.1:${address.port}`;
    const request = (token?: string, deviceId: unknown = "F4E065A84320") =>
        fetch(`${base}/devices/claim`, {
            method: "POST",
            headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
            body: JSON.stringify({ deviceId }),
        });
    const list = (token?: string) =>
        fetch(`${base}/devices`, {
            headers: token ? { authorization: `Bearer ${token}` } : {},
        });
    try {
        delete process.env.DEV_DEVICE_LINKING;
        assert.equal((await request(signToken(1))).status, 404);
        assert.equal((await list()).status, 401);
        const available = await list(signToken(1));
        assert.equal(available.status, 200);
        assert.deepEqual(await available.json(), { devices: [], mode: "development" });
        process.env.DEV_DEVICE_LINKING = "true";
        assert.equal((await request()).status, 401);
        assert.equal((await request("invalid")).status, 401);
        assert.equal((await request(signToken(3))).status, 401);
        assert.equal((await request(signToken(1), "invalid")).status, 400);
        assert.deepEqual(await (await request(signToken(1))).json(),
            { deviceId: "F4E065A84320", linked: true, mode: "development" });
        assert.equal((await request(signToken(1))).status, 200);
        assert.equal((await request(signToken(2))).status, 409);
        const owned = await list(signToken(1));
        assert.deepEqual(await owned.json(), { devices: [{ deviceId: "F4E065A84320" }], mode: "development" });
        const other = await list(signToken(2));
        assert.deepEqual(await other.json(), { devices: [], mode: "development" });
    } finally {
        await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
        database.close();
        if (original === undefined) delete process.env.DEV_DEVICE_LINKING;
        else process.env.DEV_DEVICE_LINKING = original;
    }
});

test("reading history requires ownership and returns stored readings in chronological order", async () => {
    const database = new DatabaseSync(":memory:");
    database.exec(`
        CREATE TABLE users (id INTEGER PRIMARY KEY, email_verified INTEGER NOT NULL);
        INSERT INTO users VALUES (1, 1), (2, 1), (3, 0);
        CREATE TABLE dev_device_links (
            device_id TEXT PRIMARY KEY,
            user_id INTEGER NOT NULL,
            created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
        INSERT INTO dev_device_links (device_id, user_id) VALUES ('F4E065A84320', 1);
    `);
    const app = express();
    app.use(express.json());
    app.use("/devices", createDevicesRouter(database));
    database.prepare(`
        INSERT INTO sensor_readings
            (device_id, recorded_at, temperature, humidity, soil_adc, soil_moisture, ph)
        VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run("F4E065A84320", "2026-12-15T20:00:00.000Z", 24.5, 58, 2000, 50, null);
    database.prepare(`
        INSERT INTO sensor_readings
            (device_id, recorded_at, temperature, humidity, soil_adc, soil_moisture, ph)
        VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run("F4E065A84320", "2026-12-15T20:05:00.000Z", 25.0, 59, 1900, 54, 6.8);
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing test address");
    const base = `http://127.0.0.1:${address.port}`;
    const history = (token?: string, deviceId = "F4E065A84320") =>
        fetch(`${base}/devices/${deviceId}/readings`, {
            headers: token ? { authorization: `Bearer ${token}` } : {},
        });
    try {
        assert.equal((await history()).status, 401);
        assert.equal((await history(signToken(3))).status, 401);
        assert.equal((await history(signToken(1), "invalid")).status, 400);
        assert.equal((await history(signToken(2))).status, 404);
        const response = await history(signToken(1));
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), {
            deviceId: "F4E065A84320",
            readings: [
                {
                    recordedAt: "2026-12-15T20:00:00.000Z",
                    temperature: 24.5,
                    humidity: 58,
                    soilAdc: 2000,
                    soilMoisture: 50,
                    ph: null,
                },
                {
                    recordedAt: "2026-12-15T20:05:00.000Z",
                    temperature: 25,
                    humidity: 59,
                    soilAdc: 1900,
                    soilMoisture: 54,
                    ph: 6.8,
                },
            ],
        });
    } finally {
        await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
        database.close();
    }
});
