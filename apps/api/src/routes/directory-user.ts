import type { FastifyInstance } from "fastify";

import { loadEmployeeDirectoryUsers } from "../infrastructure/employee-directory.js";

/**
 * A user from the live directory. The in-memory directory is only warmed by
 * Keycloak-authenticated traffic, so a pure API-key caller (or an admin
 * binding a key to a user nobody has logged in as since a restart) falls
 * back to Postgres and warms the cache for the next lookup.
 */
export const findDirectoryUser = async (app: FastifyInstance, userId: string) => {
  const cached = app.platform.userDirectory.getUserById(userId);
  if (cached || !app.pg?.pool || app.config.FEDERIS_BOOTSTRAP_DATA_MODE !== "external") return cached;
  try {
    const directoryUsers = await loadEmployeeDirectoryUsers(app.pg.pool, app.config.FEDERIS_DEFAULT_EMPLOYEE_MODEL_ID);
    app.platform.userDirectory.replaceAll(directoryUsers);
    return directoryUsers.find((candidate) => candidate.id === userId);
  } catch (err) {
    app.log.warn({ err }, "Could not refresh the employee directory for a user lookup");
    return undefined;
  }
};
