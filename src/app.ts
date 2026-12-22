import { Api } from "./api.ts";
import { Auth } from "./auth.ts";
import type { Ctx, Settings } from "./core/context.ts";
import { Reservations } from "./core/files.ts";
import { Db } from "./db.ts";
import { Limiter } from "./limits.ts";
import { Web } from "./web.ts";

export interface App {
    db: Db;
    ctx: Ctx;
    api: Api;
    web: Web;
}

export interface AppOptions {
    dbPath: string;
    baseUrl: string;
    settings?: Partial<Settings>;
    now?: () => number;
    log?: (m: string) => void;
}

export function openApp(o: AppOptions): App {
    const now = o.now ?? Date.now;
    const db = new Db(o.dbPath);
    const ctx: Ctx = {
        db,
        auth: new Auth(db, now),
        limiter: new Limiter(now),
        baseUrl: o.baseUrl,
        now,
        settings: {
            name: "praisewall",
            filesDir: "./data/files",
            tmpDir: "./data/tmp",
            maxPhotoBytes: 8 * 1024 * 1024,
            maxVideoBytes: 100 * 1024 * 1024,
            maxVideoSeconds: 120,
            maxPendingBytes: 2048 * 1024 * 1024,
            minFreeBytes: 1024 * 1024 * 1024,
            ...o.settings,
        },
        reserved: new Reservations(),
        log: o.log ?? (() => {}),
    };
    const api = new Api(ctx);
    const web = new Web({ api, baseUrl: o.baseUrl, log: ctx.log });
    return { db, ctx, api, web };
}
