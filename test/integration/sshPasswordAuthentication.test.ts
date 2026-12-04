import { generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { Server, type AuthContext, type AuthenticationType, type Connection } from "ssh2";
import { expect, it, vi } from "vitest";
import type { AuthProfile, ServerConfig } from "../../src/models/config";
import { AuthNotJudgedError } from "../../src/services/ssh/authErrors";
import { SilentAuthSshFactory, authProfilePasswordSecretKey, passwordSecretKey } from "../../src/services/ssh/silentAuth";
import { Ssh2Connector } from "../../src/services/ssh/ssh2Connector";

const hostKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ format: "pem", type: "pkcs1" });
const secret = "fixture-password";

async function withPasswordServer(
  authenticate: (ctx: AuthContext, peer: Connection) => void,
  test: (server: ServerConfig) => Promise<void>
): Promise<void> {
  const peers = new Set<Connection>();
  const listener = new Server({ hostKeys: [hostKey] }, (peer) => {
    peers.add(peer);
    peer.on("error", () => undefined);
    peer.on("close", () => peers.delete(peer));
    peer.on("authentication", (ctx) => authenticate(ctx, peer));
  });
  listener.listen(0, "127.0.0.1");
  try {
    await once(listener, "listening");
    const address = listener.address();
    if (!address || typeof address === "string") throw new Error("Missing test port");
    await test({
      id: "server", name: "Loopback", host: "127.0.0.1", port: address.port,
      username: "dev", authType: "password", isHidden: false
    });
  } finally {
    for (const peer of peers) peer.end();
    await new Promise<void>((resolve) => listener.close(() => resolve()));
  }
}

it.each([
  { advertised: ["keyboard-interactive"], selected: "keyboard-interactive" },
  { advertised: ["password"], selected: "password" },
  { advertised: ["keyboard-interactive", "password"], selected: "password" },
  { advertised: [], selected: "password" },
  { advertised: ["publickey"], selected: null }
] as const)("negotiates a saved password when the server offers $advertised", async ({ advertised, selected }) => {
  const methods = [...advertised];
  const attempts: string[] = [];
  await withPasswordServer((ctx, peer) => {
    attempts.push(ctx.method);
    if (ctx.method === "none") {
      ctx.reject(methods);
    } else if (methods.length > 0 && !methods.some((method) => method === ctx.method)) {
      // Some SSH servers disconnect immediately on an unsupported method.
      peer.end();
    } else if (ctx.method === "password" && ctx.password === secret) {
      ctx.accept();
    } else if (ctx.method === "keyboard-interactive") {
      ctx.prompt([{ prompt: "Password: ", echo: false }], (answers) => {
        if (answers.length === 1 && answers[0] === secret) ctx.accept();
        else ctx.reject(methods);
      });
    } else {
      ctx.reject(methods);
    }
  }, async (server) => {
    const profile: AuthProfile = { id: "profile", name: "Saved password", username: "dev", authType: "password" };
    const vault = {
      get: async (key: string) => key === authProfilePasswordSecretKey(profile.id) ? secret : undefined,
      store: vi.fn(), delete: vi.fn()
    };
    const prompt = vi.fn(async () => undefined);
    const inputPrompt = vi.fn(async () => undefined);
    const factory = new SilentAuthSshFactory(new Ssh2Connector(), vault, { prompt }, inputPrompt, () => profile);
    const connection = factory.connect({ ...server, authProfileId: profile.id });

    if (selected === null) {
      await expect(connection).rejects.toThrow("did not offer password or keyboard-interactive authentication");
      expect(attempts).toEqual(["none"]);
    } else {
      (await connection).dispose();
      expect(attempts).toEqual(["none", selected]);
    }

    expect(prompt).not.toHaveBeenCalled();
    expect(inputPrompt).not.toHaveBeenCalled();
    expect(vault.delete).not.toHaveBeenCalled();
  });
});

it.each([
  { prompt: "One-time password: ", echo: false },
  { prompt: "Password: ", echo: true }
])("a connector without a prompt handler keeps the saved password out of $prompt (echo: $echo)", async (challenge) => {
  const replies: string[][] = [];
  await withPasswordServer((ctx) => {
    if (ctx.method === "keyboard-interactive") {
      ctx.prompt([challenge], (responses) => {
        replies.push(responses);
        ctx.reject(["keyboard-interactive"]);
      });
    } else {
      ctx.reject(["keyboard-interactive"]);
    }
  }, async (server) => {
    const connector = new Ssh2Connector();
    await expect(connector.connect(server, { password: secret })).rejects.toBeInstanceOf(AuthNotJudgedError);
    expect(replies.flat()).not.toContain(secret);
  });
});

it.each([
  { initialMethods: ["keyboard-interactive"], challenges: ["Code: "], sent: ["wrong-code"], action: "preserves" },
  { initialMethods: ["keyboard-interactive"], challenges: ["One-time password: "], sent: ["wrong-code"], action: "preserves" },
  { initialMethods: ["keyboard-interactive"], challenges: ["Password + OTP: "], sent: ["wrong-code"], action: "preserves" },
  { initialMethods: ["password"], challenges: ["Code: "], sent: ["wrong-code"], action: "preserves" },
  { initialMethods: ["keyboard-interactive"], challenges: ["Password: ", "Code: "], sent: [secret, "wrong-code"], action: "preserves" },
  { initialMethods: ["keyboard-interactive"], challenges: ["Password: "], sent: [secret], action: "replaces" }
] as const)("$action a standalone password when the server rejects $challenges after offering $initialMethods", async ({
  initialMethods, challenges, sent, action
}) => {
  const methods: AuthenticationType[] = [...initialMethods];
  const answers: string[][] = [];
  await withPasswordServer((ctx, peer) => {
    if (ctx.method === "none") {
      ctx.reject(methods);
    } else if (ctx.method === "password" && methods.includes("password") && ctx.password === secret) {
      ctx.reject(["keyboard-interactive"], true);
    } else if (ctx.method === "keyboard-interactive") {
      ctx.prompt(challenges.map((prompt) => ({ prompt, echo: false })), (responses) => {
        answers.push(responses);
        ctx.reject(["keyboard-interactive"]);
      });
    } else {
      peer.end();
    }
  }, async (server) => {
    const key = passwordSecretKey(server.id);
    const vault = {
      get: async (secretKey: string) => secretKey === key ? secret : undefined,
      store: vi.fn(), delete: vi.fn()
    };
    const prompt = vi.fn(async () => undefined);
    const inputPrompt = vi.fn(async () => "wrong-code");
    const factory = new SilentAuthSshFactory(new Ssh2Connector(), vault, { prompt }, inputPrompt, undefined, () => server);

    if (action === "preserves") {
      await expect(factory.connect(server)).rejects.toBeInstanceOf(AuthNotJudgedError);
      expect(prompt).not.toHaveBeenCalled();
      expect(vault.delete).not.toHaveBeenCalled();
    } else {
      await expect(factory.connect(server)).rejects.toThrow();
      expect(prompt).toHaveBeenCalledTimes(1);
      expect(vault.delete).toHaveBeenCalledExactlyOnceWith(key);
    }
    expect(answers).toEqual([sent]);
  });
});
