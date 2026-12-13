import { randomBytes, sign } from "node:crypto";
import { readFile } from "node:fs/promises";
import { setTimeout as wait } from "node:timers/promises";

const vaultOrigin = "http://vault.vault.svc.cluster.local:8200";
const identityOrigin = "https://cloudidentity.googleapis.com";
const tokenUrl = "https://oauth2.googleapis.com/token";
const account = "platform-google-groups@org-service-accounts-401323.iam.gserviceaccount.com";
const domain = "suncoast.systems";
const nonce = randomBytes(12).toString("hex");
const fixtureEmail = "platform-groups-check-" + nonce + "@" + domain;
const fixtureDescription = "Disposable Suncoast Google Groups verification " + nonce;
const groupResource = /^groups\/[a-zA-Z0-9_-]+$/;
const statusName = /^[A-Z0-9_]{1,65}$/;

class VerificationError extends Error {}

function fail(message) {
  throw new VerificationError(message);
}

async function request(url, { action, method = "GET", headers, json, form } = {}) {
  try {
    const response = await fetch(url, {
      method,
      headers: { ...headers, ...(json && { "Content-Type": "application/json" }) },
      body: json ? JSON.stringify(json) : form,
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    return { ok: response.ok, status: response.status, data: await response.json().catch(() => null) };
  } catch {
    fail(action + " could not reach the API.");
  }
}

function requireSuccess(result, action) {
  if (result.ok && result.data && typeof result.data === "object" && !result.data.error) return result.data;
  const error = result.data?.error;
  const reason = error?.details?.find(detail => statusName.test(detail.reason))?.reason ?? error?.status;
  const code = Number.isInteger(error?.code) ? error.code : result.status;
  fail(action + " failed (" + code + (statusName.test(reason ?? "") ? " " + reason : "") + ").");
}

async function credentialFromVault() {
  const jwt = (await readFile("/var/run/verification/vault-jwt", "utf8")).trim();
  const login = requireSuccess(await request(vaultOrigin + "/v1/auth/kubernetes/login", {
    action: "Vault workload login",
    method: "POST",
    json: { role: "platform-google-groups-verification", jwt },
  }), "Vault workload login");
  const token = login.auth?.client_token;
  if (typeof token !== "string" || !token) fail("Vault returned no token for the dedicated workload.");
  const result = requireSuccess(await request(vaultOrigin + "/v1/secret/data/platform-google-groups-service-account", {
    action: "Read platform Google Groups key",
    headers: { "X-Vault-Token": token },
  }), "Read platform Google Groups key");
  let credential;
  try { credential = JSON.parse(result.data?.data?.value); }
  catch { fail("The Vault value is not a Google service account JSON document."); }
  if (credential?.type !== "service_account" || credential.client_email !== account ||
      typeof credential.private_key !== "string" || !credential.private_key) {
    fail("The Vault credential does not match the expected dedicated Google Groups service account.");
  }
  return credential;
}

async function authenticate(credential) {
  const encode = value => Buffer.from(JSON.stringify(value)).toString("base64url");
  const issuedAt = Math.floor(Date.now() / 1000);
  const unsigned = encode({ alg: "RS256", typ: "JWT" }) + "." + encode({
    iss: credential.client_email,
    scope: "https://www.googleapis.com/auth/cloud-identity.groups",
    aud: tokenUrl,
    iat: issuedAt,
    exp: issuedAt + 300,
  });
  const assertion = unsigned + "." + sign("RSA-SHA256", Buffer.from(unsigned), credential.private_key).toString("base64url");
  const data = requireSuccess(await request(tokenUrl, {
    action: "Direct Google authentication",
    method: "POST",
    form: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }),
  }), "Direct Google authentication");
  if (typeof data.access_token !== "string" || !data.access_token) fail("Google returned no access token.");
  return data.access_token;
}

async function poll(action, probe, attempts = 16) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    const result = await probe();
    if (result !== undefined) return result;
    if (attempt < attempts - 1) await wait(2_000);
  }
  fail(action + " was not confirmed.");
}

async function findListed(google, path, parameters, field, action, predicate) {
  const pages = new Set();
  let pageToken;
  do {
    const query = new URLSearchParams({ ...parameters, ...(pageToken && { pageToken }) });
    const response = requireSuccess(await google(path + "?" + query, { action }), action);
    const entries = response[field] ?? [];
    if (!Array.isArray(entries)) fail(action + " returned an invalid collection.");
    const match = entries.find(predicate);
    if (match) return match;
    pageToken = response.nextPageToken;
    if (pageToken) {
      if (typeof pageToken !== "string" || pages.has(pageToken) || pages.size >= 64) {
        fail(action + " did not finish pagination.");
      }
      pages.add(pageToken);
    }
  } while (pageToken);
}

async function verifyGroups(accessToken) {
  const google = (path, options) => request(identityOrigin + "/v1/" + path, {
    ...options, headers: { Authorization: "Bearer " + accessToken },
  });
  const groupLookup = email => google("groups:lookup?" + new URLSearchParams({ "groupKey.id": email }), {
    action: "Look up Google group",
  });
  const groupDetails = async name => {
    if (!groupResource.test(name)) fail("Google returned an invalid group resource name.");
    return requireSuccess(await google(name, { action: "Read Google group" }), "Read Google group");
  };
  const preview = requireSuccess(await groupLookup("suncoast-research-preview-testers@" + domain), "Read the existing preview group");
  const { parent } = await groupDetails(preview.name);
  if (!/^customers\/C[a-zA-Z0-9_-]+$/.test(parent)) fail("Google returned an invalid Workspace customer.");
  const listedFixture = () => findListed(google, "groups", { parent, view: "BASIC", pageSize: "1000" },
    "groups", "List Workspace groups", group => group.groupKey?.id === fixtureEmail ||
      group.additionalGroupKeys?.some(key => key.id === fixtureEmail));
  if (await listedFixture()) fail("The disposable group address is already in use.");

  console.log("Disposable group:", fixtureEmail);
  let creationAttempted = false;
  let fixture;
  const findFixture = async () => {
    const found = await listedFixture();
    if (!found) return undefined;
    const { name } = found;
    const live = await groupDetails(name);
    if (live.groupKey?.id !== fixtureEmail || live.description !== fixtureDescription || live.parent !== parent) {
      fail("The group does not match this run's disposable marker.");
    }
    return name;
  };

  try {
    creationAttempted = true;
    const created = await google("groups?initialGroupConfig=EMPTY", {
      action: "Create ownerless disposable group",
      method: "POST",
      json: {
        parent,
        description: fixtureDescription,
        displayName: "Suncoast membership verification " + nonce,
        groupKey: { id: fixtureEmail },
        labels: { "cloudidentity.googleapis.com/groups.discussion_forum": "" },
      },
    });
    if (!created.ok && created.status >= 400 && created.status < 500) creationAttempted = false;
    requireSuccess(created, "Create ownerless disposable group");
    fixture = await poll("Disposable group creation", findFixture);
    console.log("Created and verified the ownerless disposable group.");

    const findMember = knownName => findListed(google, fixture + "/memberships", { view: "FULL", pageSize: "500" },
      "memberships", "List disposable group members", entry => entry.preferredMemberKey?.id === account ||
        (knownName !== undefined && entry.name === knownName));
    if (await findMember()) fail("The disposable group already contains the test member.");

    requireSuccess(await google(fixture + "/memberships", {
      action: "Add disposable group member",
      method: "POST",
      json: { preferredMemberKey: { id: account }, roles: [{ name: "MEMBER" }] },
    }), "Add disposable group member");
    const member = await poll("Member addition", async () => {
      const detail = await findMember();
      if (!detail) return undefined;
      const { name } = detail;
      if (typeof name !== "string" || !name.startsWith(fixture + "/memberships/") ||
          !/^[a-zA-Z0-9_-]+$/.test(name.slice((fixture + "/memberships/").length))) {
        fail("Google returned a membership outside the disposable group.");
      }
      return detail.roles?.some(role => role.name === "MEMBER") ? name : undefined;
    });
    console.log("Added the test service account and verified its MEMBER role.");

    requireSuccess(await google(member, { action: "Remove disposable group member", method: "DELETE" }), "Remove disposable group member");
    await poll("Member removal", async () => (await findMember(member)) ? undefined : true);
    console.log("Removed the test member and confirmed it was absent.");
  } finally {
    if (creationAttempted) {
      const ready = fixture ?? await poll("Disposable group recovery before cleanup", findFixture);
      if (await findFixture() !== ready) fail("Could not reverify the disposable group before cleanup.");
      requireSuccess(await google(ready, { action: "Delete disposable group", method: "DELETE" }), "Delete disposable group");
      await poll("Disposable group cleanup", async () => (await listedFixture()) ? undefined : true);
      console.log("Deleted the disposable group and confirmed its address was absent.");
    }
  }
}

try {
  const credential = await credentialFromVault();
  console.log("The dedicated Vault role read the expected Google service account key.");
  const token = await authenticate(credential);
  console.log("Authenticated directly to Google as the platform Groups service account.");
  await verifyGroups(token);
  console.log("Google Groups verification passed.");
} catch (error) {
  console.error(error instanceof VerificationError ? error.message : "Unexpected verification failure.");
  process.exitCode = 1;
}
