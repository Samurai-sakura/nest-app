import { Logger } from "@nestjs/common";

jest.mock("@nestjs/typeorm", () => ({ InjectDataSource: () => () => undefined }));

import { Grant } from "../../access-control/rbac/entities/grant.entity";
import { GrantAction } from "../../access-control/rbac/entities/grant-action.entity";
import { Permission } from "../../access-control/rbac/entities/permission.entity";
import { PermissionAction } from "../../access-control/rbac/entities/permission-action.entity";
import { Role } from "../../access-control/rbac/entities/role.entity";
import {
  TRANSFORMATIONS_ACTIONS,
  TransformationsBootstrapService,
} from "./transformations-bootstrap.service";

type Row = Record<string, unknown> & { id?: string };
type Tables = Map<unknown, Row[]>;

function fakeDatabase(roles: string[]) {
  let tables: Tables = new Map<unknown, Row[]>([
    [Role, roles.map((name) => ({ id: `role-${name}`, name }))],
    [Permission, []],
    [PermissionAction, []],
    [Grant, []],
    [GrantAction, []],
  ]);
  let sequence = 0;
  const types = new WeakMap<Row, unknown>();
  const failures = { transaction: null as Error | null, exists: null as Error | null, afterGrant: false };

  const matches = (row: Row, where: Row) => Object.entries(where).every(([key, value]) => row[key] === value);

  const manager = {
    query: jest.fn().mockResolvedValue([]),
    create: (entity: unknown, data: Row) => {
      const row = { ...data };
      types.set(row, entity);
      return row;
    },
    exists: jest.fn(async (entity: unknown, options: { where: Row }) => {
      if (failures.exists) throw failures.exists;
      return tables.get(entity)!.some((row) => matches(row, options.where));
    }),
    findOne: async (entity: unknown, options: { where: Row }) =>
      tables.get(entity)!.find((row) => matches(row, options.where)) ?? null,
    save: async (target: Row | Row[]) => {
      const list = Array.isArray(target) ? target : [target];
      const type = types.get(list[0]);
      if (type === Grant && failures.afterGrant) throw new Error("grant insert failed");
      const rows = list.map((row) => ({ ...row, id: `id-${++sequence}` }));
      tables.get(type)!.push(...rows);
      return Array.isArray(target) ? rows : rows[0];
    },
    insert: async (entity: unknown, rows: Row[]) => {
      tables.get(entity)!.push(...rows);
    },
  };

  const dataSource = {
    manager,
    transaction: jest.fn(async (work: (m: typeof manager) => Promise<unknown>) => {
      if (failures.transaction) throw failures.transaction;
      const snapshot: Tables = new Map([...tables].map(([key, rows]) => [key, rows.map((row) => ({ ...row }))]));
      try {
        return await work(manager);
      } catch (error) {
        tables = snapshot;
        throw error;
      }
    }),
  };

  return {
    dataSource,
    manager,
    failures,
    rows: (entity: unknown) => tables.get(entity)!,
    removeRole: (name: string) => {
      tables.set(Role, tables.get(Role)!.filter((row) => row.name !== name));
    },
    addRole: (name: string) => {
      tables.get(Role)!.push({ id: `role-${name}`, name });
    },
  };
}

describe("TransformationsBootstrapService", () => {
  let log: jest.SpyInstance;
  let error: jest.SpyInstance;

  beforeAll(() => {
    log = jest.spyOn(Logger.prototype, "log").mockImplementation();
    error = jest.spyOn(Logger.prototype, "error").mockImplementation();
  });

  afterAll(() => jest.restoreAllMocks());

  beforeEach(() => {
    log.mockClear();
    error.mockClear();
  });

  function setup(roles = ["user", "admin"]) {
    const db = fakeDatabase(roles);
    const service = new TransformationsBootstrapService(db.dataSource as never);
    return { db, service };
  }

  function grantedActions(db: ReturnType<typeof fakeDatabase>, role: string) {
    const grant = db.rows(Grant).find((row) => row.roleId === `role-${role}`);
    if (!grant) return null;
    if (grant.allActions) return "all";
    const names = new Map(db.rows(PermissionAction).map((row) => [row.id, row.name]));
    return db
      .rows(GrantAction)
      .filter((row) => row.grantId === grant.id)
      .map((row) => names.get(row.permissionActionId as string))
      .sort();
  }

  it("creates the permission with all actions on first install", async () => {
    const { db, service } = setup();

    await expect(service.ensure()).resolves.toBe("installed");

    expect(db.rows(Permission)).toEqual([
      expect.objectContaining({ name: "transformations", description: expect.any(String) }),
    ]);
    expect(db.rows(PermissionAction).map((row) => row.name)).toEqual([...TRANSFORMATIONS_ACTIONS]);
    expect(db.manager.query).toHaveBeenCalledWith(expect.stringContaining("FOR UPDATE"), [1]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("Transformations bootstrap completed"));
  });

  it("grants convert, history and download to the user role", async () => {
    const { db, service } = setup();

    await service.ensure();

    expect(grantedActions(db, "user")).toEqual(["convert", "download", "history"]);
  });

  it("grants every action to the admin role", async () => {
    const { db, service } = setup();

    await service.ensure();

    expect(grantedActions(db, "admin")).toBe("all");
  });

  it("installs without an admin role", async () => {
    const { db, service } = setup(["user"]);

    await expect(service.ensure()).resolves.toBe("installed");
    expect(db.rows(Grant)).toHaveLength(1);
  });

  it("does not restore revoked grants on a repeated run", async () => {
    const { db, service } = setup();
    await service.ensure();
    db.rows(GrantAction).splice(0);
    db.rows(Grant).splice(1);
    const before = {
      grants: [...db.rows(Grant)],
      actions: [...db.rows(PermissionAction)],
    };

    await expect(service.ensure()).resolves.toBe("already_installed");

    expect(db.rows(Grant)).toEqual(before.grants);
    expect(db.rows(GrantAction)).toEqual([]);
    expect(db.rows(PermissionAction)).toEqual(before.actions);
  });

  it("does not recreate removed actions on a repeated run", async () => {
    const { db, service } = setup();
    await service.ensure();
    const remaining = db.rows(PermissionAction).filter((row) => row.name !== "download_any");
    db.rows(PermissionAction).splice(0, Infinity, ...remaining);

    await service.ensure();

    expect(db.rows(PermissionAction).map((row) => row.name)).not.toContain("download_any");
  });

  it("creates nothing and reports missing_user_role when the user role is absent", async () => {
    const { db, service } = setup(["admin"]);

    await expect(service.ensure()).resolves.toBe("missing_user_role");

    expect(db.rows(Permission)).toEqual([]);
    expect(db.rows(Grant)).toEqual([]);
    expect(error).toHaveBeenCalledWith(
      "Transformations bootstrap blocked reason=missing_role role=user",
    );
  });

  it("rolls back a partial install", async () => {
    const { db, service } = setup();
    db.failures.afterGrant = true;

    await expect(service.ensure()).resolves.toBe("unavailable");

    expect(db.rows(Permission)).toEqual([]);
    expect(db.rows(PermissionAction)).toEqual([]);
  });

  it("reports unavailable and logs only the code when the database fails", async () => {
    const { db, service } = setup();
    db.failures.transaction = Object.assign(new Error("connect ECONNREFUSED 10.0.0.5:5432"), {
      code: "ECONNREFUSED",
    });

    await expect(service.ensure()).resolves.toBe("unavailable");
    expect(error).toHaveBeenCalledWith("Transformations bootstrap failed code=ECONNREFUSED");
  });

  it("runs the install on application bootstrap", async () => {
    const { db, service } = setup();

    await service.onApplicationBootstrap();

    expect(db.rows(Permission)).toHaveLength(1);
  });

  describe("checkReady", () => {
    it("is ready after install while the user role exists", async () => {
      const { db, service } = setup();
      await service.ensure();
      db.dataSource.transaction.mockClear();

      await expect(service.checkReady()).resolves.toBe(true);
      expect(db.dataSource.transaction).not.toHaveBeenCalled();
    });

    it("stops being ready when the user role is deleted later", async () => {
      const { db, service } = setup();
      await service.ensure();
      db.removeRole("user");

      await expect(service.checkReady()).resolves.toBe(false);
    });

    it("installs on a later check once the user role appears", async () => {
      const { db, service } = setup([]);
      await expect(service.checkReady()).resolves.toBe(false);

      db.addRole("user");

      await expect(service.checkReady()).resolves.toBe(true);
      expect(db.rows(Permission)).toHaveLength(1);
    });

    it("is not ready when the database is unavailable", async () => {
      const { db, service } = setup();
      db.failures.exists = Object.assign(new Error("timeout"), { code: "57P01" });

      await expect(service.checkReady()).resolves.toBe(false);
      expect(error).toHaveBeenCalledWith("Transformations readiness check failed code=57P01");
    });
  });
});
