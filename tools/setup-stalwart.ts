import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";

interface SuiteConfig {
  sessionUrl: string;
  users: {
    primary: { username: string; password: string };
    secondary?: { username: string; password: string };
  };
}

const CORE = "urn:ietf:params:jmap:core";
const MAIL = "urn:ietf:params:jmap:mail";
const STALWART = "urn:stalwart:jmap";

const EMAIL_INDEX_FIELDS = [
  "from",
  "to",
  "cc",
  "bcc",
  "subject",
  "body",
  "attachment",
  "receivedAt",
  "sentAt",
  "size",
  "hasAttachment",
  "headers",
];

function basicAuth(credentials: string): string {
  return `Basic ${Buffer.from(credentials).toString("base64")}`;
}

function originOf(url: string): string {
  return new URL(url).origin;
}

class Management {
  constructor(
    private readonly origin: string,
    private readonly adminAuth: string,
  ) {}

  private async request(
    auth: string,
    using: string[],
    methodCalls: unknown[],
  ): Promise<any> {
    const response = await fetch(`${this.origin}/jmap`, {
      method: "POST",
      headers: { Authorization: auth, "Content-Type": "application/json" },
      body: JSON.stringify({ using, methodCalls }),
    });
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} for ${methodCalls[0]}: ${text}`);
    }
    return JSON.parse(text);
  }

  async adminAccountId(): Promise<string> {
    const response = await fetch(`${this.origin}/jmap/session`, {
      headers: { Authorization: this.adminAuth },
    });
    if (!response.ok) {
      throw new Error(`Session fetch failed: HTTP ${response.status}`);
    }
    const session = (await response.json()) as { accounts: Record<string, unknown> };
    const accountId = Object.keys(session.accounts)[0];
    if (!accountId) {
      throw new Error("Admin session has no accounts");
    }
    return accountId;
  }

  manage(methodCalls: unknown[]): Promise<any> {
    return this.request(this.adminAuth, [CORE, STALWART], methodCalls);
  }

  asUser(credentials: string, methodCalls: unknown[]): Promise<any> {
    return this.request(basicAuth(credentials), [CORE, MAIL], methodCalls);
  }

  async userAccountId(credentials: string): Promise<string> {
    const response = await fetch(`${this.origin}/jmap/session`, {
      headers: { Authorization: basicAuth(credentials) },
    });
    if (!response.ok) {
      throw new Error(`Login failed for user: HTTP ${response.status}`);
    }
    const session = (await response.json()) as {
      primaryAccounts: Record<string, string>;
    };
    const accountId = session.primaryAccounts[MAIL];
    if (!accountId) {
      throw new Error("User session has no primary mail account");
    }
    return accountId;
  }
}

async function ensureDomain(api: Management, admin: string, name: string): Promise<string> {
  const existing = await api.manage([
    ["x:Domain/get", { accountId: admin, properties: ["id", "name"] }, "0"],
  ]);
  const list = existing.methodResponses[0][1].list as Array<{ id: string; name: string }>;
  const found = list.find((d) => d.name === name);
  if (found) {
    return found.id;
  }
  const created = await api.manage([
    ["x:Domain/set", { accountId: admin, create: { d: { name } } }, "0"],
  ]);
  return required(created, "created", "d", "domain");
}

async function queryAccountIdByName(
  api: Management,
  admin: string,
  name: string,
): Promise<string | undefined> {
  const response = await api.manage([
    ["x:Account/query", { accountId: admin, filter: { name } }, "0"],
  ]);
  const ids = response.methodResponses[0][1].ids as string[] | undefined;
  return ids?.[0];
}

async function ensureUser(
  api: Management,
  admin: string,
  domainId: string,
  localPart: string,
  credentials: string,
): Promise<string> {
  const password = credentials.slice(credentials.indexOf(":") + 1);
  const response = await api.manage([
    [
      "x:Account/set",
      {
        accountId: admin,
        create: {
          a: {
            "@type": "User",
            name: localPart,
            domainId,
            credentials: { "0": { "@type": "Password", secret: password } },
            encryptionAtRest: { "@type": "Disabled" },
            permissions: { "@type": "Inherit" },
            roles: { "@type": "User" },
            locale: "en_US",
          },
        },
      },
      "0",
    ],
  ]);
  const args = response.methodResponses[0][1];
  const created = args.created?.a?.id;
  if (created) {
    return created;
  }
  if (existsError(args.notCreated?.a)) {
    return api.userAccountId(credentials);
  }
  throw new Error(`Failed to create user ${localPart}: ${JSON.stringify(args.notCreated ?? args)}`);
}

function existsError(notCreated: any): boolean {
  return (
    notCreated?.type === "alreadyExists" || notCreated?.type === "primaryKeyViolation"
  );
}

async function ensureGroup(
  api: Management,
  admin: string,
  domainId: string,
  localPart: string,
): Promise<string> {
  const response = await api.manage([
    [
      "x:Account/set",
      {
        accountId: admin,
        create: {
          g: {
            "@type": "Group",
            name: localPart,
            domainId,
            description: "Cross-account test group",
          },
        },
      },
      "0",
    ],
  ]);
  const args = response.methodResponses[0][1];
  const created = args.created?.g?.id;
  if (created) {
    return created;
  }
  const notCreated = args.notCreated?.g;
  if (existsError(notCreated)) {
    const id =
      notCreated?.objectId?.id ?? (await queryAccountIdByName(api, admin, localPart));
    if (id) {
      return id;
    }
  }
  throw new Error(`Failed to create group ${localPart}: ${JSON.stringify(args.notCreated ?? args)}`);
}

async function addGroupMembership(
  api: Management,
  admin: string,
  userId: string,
  groupId: string,
): Promise<void> {
  const response = await api.manage([
    [
      "x:Account/set",
      { accountId: admin, update: { [userId]: { memberGroupIds: { [groupId]: true } } } },
      "0",
    ],
  ]);
  assertUpdated(response, "x:Account/set", userId, "group membership");
}

async function enableHeaderIndexing(api: Management, admin: string): Promise<void> {
  const indexEmailFields = Object.fromEntries(EMAIL_INDEX_FIELDS.map((f) => [f, true]));
  const response = await api.manage([
    ["x:Search/set", { accountId: admin, update: { singleton: { indexEmailFields } } }, "0"],
  ]);
  assertUpdated(response, "x:Search/set", "singleton", "header indexing");
}

async function reload(api: Management, admin: string): Promise<void> {
  await api.manage([
    ["x:Action/set", { accountId: admin, create: { c: { "@type": "ReloadSettings" } } }, "0"],
  ]);
  await api.manage([
    ["x:Action/set", { accountId: admin, create: { c: { "@type": "InvalidateCaches" } } }, "0"],
  ]);
}

async function ensureGroupInbox(
  api: Management,
  groupId: string,
  ownerCredentials: string,
): Promise<void> {
  const existing = await api.asUser(ownerCredentials, [
    ["Mailbox/get", { accountId: groupId, properties: ["id", "role"] }, "0"],
  ]);
  const list = existing.methodResponses[0][1].list as Array<{ id: string; role: string | null }>;
  if (list.some((m) => m.role === "inbox")) {
    return;
  }
  await api.asUser(ownerCredentials, [
    [
      "Mailbox/set",
      { accountId: groupId, create: { i: { name: "Inbox", role: "inbox" } } },
      "0",
    ],
  ]);
}

function required(response: any, bucket: string, key: string, label: string): string {
  const args = response.methodResponses[0][1];
  const id = args?.[bucket]?.[key]?.id;
  if (typeof id !== "string") {
    throw new Error(`Failed to create ${label}: ${JSON.stringify(args)}`);
  }
  return id;
}

function assertUpdated(response: any, method: string, key: string, label: string): void {
  const args = response.methodResponses[0][1];
  if (!args?.updated || !(key in args.updated)) {
    throw new Error(`Failed to update ${label} (${method}): ${JSON.stringify(args)}`);
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      config: { type: "string", short: "c", default: "config-stalwart.json" },
      admin: { type: "string", default: "admin:admin" },
    },
    strict: true,
  });

  const config = JSON.parse(readFileSync(values.config!, "utf-8")) as SuiteConfig;
  const primary = config.users.primary;
  const secondary = config.users.secondary;
  if (!primary?.username || !primary?.password) {
    throw new Error("config users.primary must have username and password");
  }
  if (!secondary?.username || !secondary?.password) {
    throw new Error("config users.secondary is required to provision cross-account tests");
  }

  const origin = originOf(config.sessionUrl);
  const [primaryLocal, domainName] = primary.username.split("@");
  const secondaryLocal = secondary.username.split("@")[0];
  if (!primaryLocal || !domainName) {
    throw new Error("users.primary.username must be a full email address");
  }

  const api = new Management(origin, basicAuth(values.admin!));

  process.stdout.write(`Provisioning ${origin} (domain ${domainName})\n`);
  const admin = await api.adminAccountId();

  const domainId = await ensureDomain(api, admin, domainName);
  process.stdout.write(`  domain ${domainName} -> ${domainId}\n`);

  const primaryId = await ensureUser(
    api,
    admin,
    domainId,
    primaryLocal,
    `${primary.username}:${primary.password}`,
  );
  process.stdout.write(`  user ${primary.username} -> ${primaryId}\n`);

  const secondaryId = await ensureUser(
    api,
    admin,
    domainId,
    secondaryLocal!,
    `${secondary.username}:${secondary.password}`,
  );
  process.stdout.write(`  user ${secondary.username} -> ${secondaryId}\n`);

  await enableHeaderIndexing(api, admin);
  process.stdout.write("  enabled custom-header indexing\n");

  const groupId = await ensureGroup(api, admin, domainId, "jmapshared");
  await addGroupMembership(api, admin, primaryId, groupId);
  process.stdout.write(`  shared group jmapshared -> ${groupId} (member: ${primary.username})\n`);

  await reload(api, admin);

  await ensureGroupInbox(api, groupId, `${primary.username}:${primary.password}`);
  process.stdout.write("  group inbox ready\n");

  process.stdout.write("Done. All preconditions for the full test run are in place.\n");
}

main().catch((err) => {
  process.stderr.write(`\nSetup failed: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
