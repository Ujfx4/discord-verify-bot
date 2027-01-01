// Discord 認証ボタンBot（Cloudflare Workers / HTTP Interactions）
// ボタンを押した人に認証済みロールを付け、非公開のログチャンネルへ記録します。
// もう一度押してもロールは外れません（トグルではありません）。
//
// 必要な環境変数（Cloudflare の Settings > Variables and Secrets に登録）:
//   DISCORD_PUBLIC_KEY  … Developer Portal の General Information にある Public Key
//   DISCORD_BOT_TOKEN   … Bot トークン（Secret として登録。チャットには送らない）
//   GUILD_ID            … 対象サーバーのID
//   VERIFY_ROLE_ID      … 付与する「認証済み」ロールのID
//   LOG_CHANNEL_ID      … 認証ログを送る非公開チャンネルのID
//   SETUP_SECRET        … パネル設置URL用の長いランダム文字列（設置後に削除してよい）
//   MIN_ACCOUNT_AGE_DAYS… 任意。アカウント作成からこの日数未満は認証不可。未設定/0で無効
//   VERIFY_MODE         … 任意。"twitter_id" でTwitter ID提示のみ（即ロール付与＋ログ）、
//                         "twitter" でID提示＋確認コード＋管理者承認。
//                         未設定ならボタン一発の通常モード
//   VERIFY_CODE_SECRET  … 任意（twitterモード用）。確認コード生成用の長いランダム文字列
//   DISCORD_APPLICATION_ID … チケット機能用。Bot自身のユーザーID（Application IDと同じ）
//   TICKET_CATEGORY_ID  … チケット用カテゴリのID
//   TICKET_STAFF_ROLE_IDS… チケットを見られる管理人ロールのID（複数はカンマ区切り）
//   TICKET_CLOSED_CATEGORY_ID … 閉じたチケットを移動するカテゴリのID
//   TICKET_LOG_CHANNEL_ID … チケット作成・終了の通知先チャンネルID

const API = "https://discord.com/api/v10";
const PANEL = {
  title: "認証",
  description:
    "\"認証する\"を押しX(Twitter)のIDもしくはURLを入力してください。\n" +
    "入力すると、認証済みロールが付き、ほかのチャンネルが閲覧できます",
  buttonLabel: "認証する",
  color: 0x57f287,
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/") {
      return text("ok");
    }
    if (request.method === "GET" && url.pathname === "/setup") {
      return setupPanel(url, env);
    }
    if (request.method === "POST" && url.pathname === "/interactions") {
      return handleInteraction(request, env);
    }
    return text("not found", 404);
  },
};

async function handleInteraction(request, env) {
  const signature = request.headers.get("x-signature-ed25519") || "";
  const timestamp = request.headers.get("x-signature-timestamp") || "";
  const body = await request.text();

  if (!(await verifySignature(env.DISCORD_PUBLIC_KEY, signature, timestamp, body))) {
    return text("invalid request signature", 401);
  }

  let interaction;
  try {
    interaction = JSON.parse(body);
  } catch {
    return text("bad json", 400);
  }

  // Discord の接続確認（PING）
  if (interaction.type === 1) return json({ type: 1 });

  const customId = interaction.data?.custom_id || "";

  // ボタン押下
  if (interaction.type === 3 && customId === "verify_role") {
    if (env.VERIFY_MODE === "twitter" || env.VERIFY_MODE === "twitter_id") {
      return openTwitterModal(interaction, env);
    }
    return verifyMember(interaction, env);
  }
  // Twitter ID入力フォームの送信
  if (interaction.type === 5 && customId === "twitter_verify") {
    if (env.VERIFY_MODE === "twitter_id") return twitterIdVerify(interaction, env);
    return twitterCodeStep(interaction, env);
  }
  // 「コードを書いたので申請する」
  if (interaction.type === 3 && customId.startsWith("twitter_ready:")) {
    return twitterApply(interaction, env, customId.slice("twitter_ready:".length));
  }
  // チケット作成／終了
  if (interaction.type === 3 && customId === "ticket_create") {
    return createTicket(interaction, env);
  }
  if (interaction.type === 3 && customId.startsWith("ticket_close:")) {
    return closeTicket(interaction, env, customId.slice("ticket_close:".length));
  }
  // 管理者の承認／却下（ログチャンネルのボタン）
  if (interaction.type === 3 && customId.startsWith("twitter_approve:")) {
    return twitterDecide(interaction, env, customId, true);
  }
  if (interaction.type === 3 && customId.startsWith("twitter_reject:")) {
    return twitterDecide(interaction, env, customId, false);
  }

  return ephemeral("この操作には対応していません。");
}

async function verifyMember(interaction, env) {
  const guildId = interaction.guild_id;
  const user = interaction.member?.user;
  const memberRoles = interaction.member?.roles || [];

  if (!guildId || !user) return ephemeral("サーバー内でのみ使えます。");
  if (env.GUILD_ID && guildId !== env.GUILD_ID) {
    return ephemeral("このサーバーでは使えません。");
  }
  if (memberRoles.includes(env.VERIFY_ROLE_ID)) {
    return ephemeral("すでに認証済みです。");
  }

  const minAgeDays = Number(env.MIN_ACCOUNT_AGE_DAYS || 0);
  if (minAgeDays > 0) {
    const createdMs = Number(BigInt(user.id) >> 22n) + 1420070400000;
    if (Date.now() - createdMs < minAgeDays * 86400000) {
      await sendLog(env, user, "認証を保留（アカウントが新しい）", 0xfee75c).catch(() => {});
      return ephemeral(
        `アカウント作成から${minAgeDays}日たってから、もう一度押してください。`
      );
    }
  }

  const res = await discord(env, "PUT",
    `/guilds/${guildId}/members/${user.id}/roles/${env.VERIFY_ROLE_ID}`,
    null, "認証ボタンによるロール付与");

  if (!res.ok) {
    await sendLog(env, user, `認証に失敗（HTTP ${res.status}）`, 0xed4245).catch(() => {});
    return ephemeral(
      "認証に失敗しました。Botのロールが認証済みロールより上にあるか、管理者に確認してもらってください。"
    );
  }

  let logNote = "";
  try {
    await sendLog(env, user, "認証が完了しました", PANEL.color);
  } catch {
    logNote = "\n（ログの送信だけ失敗しました）";
  }
  return ephemeral(`✅ 認証が完了しました。${logNote}`);
}

// ---- Twitterモード ----
// 流れ: ボタン → ID入力フォーム → 確認コード表示 → 本人がTwitterの
// プロフィール（または投稿）にコードを書く → 「申請する」 → ログチャンネルに
// 申請が届く → 管理者がプロフィールでコードを確認して承認ボタン → ロール付与。
// コードを書けるのはそのアカウントの持ち主だけなので、他人のID提示では通らない。

function openTwitterModal(interaction, env) {
  if (interaction.member?.roles?.includes(env.VERIFY_ROLE_ID)) {
    return ephemeral("すでに認証済みです。");
  }
  return json({
    type: 9, // モーダル表示
    data: {
      custom_id: "twitter_verify",
      title: "Twitterアカウントで認証",
      components: [{
        type: 1,
        components: [{
          type: 4, // テキスト入力
          custom_id: "twitter_id",
          label: "TwitterのIDまたはリンク",
          style: 1,
          placeholder: "@username または https://x.com/username",
          required: true,
          max_length: 100,
        }],
      }],
    },
  });
}

function parseTwitterHandle(input) {
  const s = String(input || "").trim();
  const urlMatch = s.match(/^(?:https?:\/\/)?(?:www\.)?(?:x\.com|twitter\.com)\/@?([A-Za-z0-9_]{1,15})\/?(?:\?.*)?$/i);
  if (urlMatch) return urlMatch[1];
  const plain = s.match(/^@?([A-Za-z0-9_]{1,15})$/);
  return plain ? plain[1] : null;
}

// ID提示のみモード: 形式チェック → 即ロール付与 → DiscordとTwitterの対応をログに残す。
// 本人確認はしない（他人のIDでも通る）代わりに、誰がどのIDを提示したかは後から追える。
async function twitterIdVerify(interaction, env) {
  const user = interaction.member?.user;
  if (!interaction.guild_id || !user) return ephemeral("サーバー内でのみ使えます。");
  if (env.GUILD_ID && interaction.guild_id !== env.GUILD_ID) {
    return ephemeral("このサーバーでは使えません。");
  }
  if (interaction.member?.roles?.includes(env.VERIFY_ROLE_ID)) {
    return ephemeral("すでに認証済みです。");
  }
  const value = interaction.data?.components?.[0]?.components?.[0]?.value;
  const handle = parseTwitterHandle(value);
  if (!handle) {
    return ephemeral("TwitterのIDが読み取れませんでした。`@username` か `https://x.com/username` の形で入れてください。");
  }

  const res = await discord(env, "PUT",
    `/guilds/${interaction.guild_id}/members/${user.id}/roles/${env.VERIFY_ROLE_ID}`,
    null, `Twitter ID提示による認証（@${handle}）`);
  if (!res.ok) {
    return ephemeral("認証に失敗しました。Botのロールが認証済みロールより上にあるか、管理者に確認してもらってください。");
  }

  const unix = Math.floor(Date.now() / 1000);
  let logNote = "";
  try {
    const log = await discord(env, "POST", `/channels/${env.LOG_CHANNEL_ID}/messages`, {
      embeds: [{
        title: "認証が完了しました（Twitter ID提示）",
        color: PANEL.color,
        fields: [
          { name: "Discord", value: `<@${user.id}>（${user.username}）`, inline: true },
          { name: "Discord ID", value: user.id, inline: true },
          { name: "Twitter", value: `[@${handle}](https://x.com/${handle})`, inline: true },
          { name: "ロール", value: `<@&${env.VERIFY_ROLE_ID}>`, inline: true },
          { name: "日時", value: `<t:${unix}:F>（<t:${unix}:R>）` },
        ],
      }],
      allowed_mentions: { parse: [] },
    });
    if (!log.ok) throw new Error(`log failed: ${log.status}`);
  } catch {
    logNote = "\n（ログの送信だけ失敗しました）";
  }
  return ephemeral(`✅ 認証が完了しました。Twitter: @${handle}${logNote}`);
}

async function twitterCode(env, discordUserId, handle) {
  const secret = env.VERIFY_CODE_SECRET || env.DISCORD_BOT_TOKEN || "";
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const sig = new Uint8Array(await crypto.subtle.sign(
    "HMAC", key,
    new TextEncoder().encode(`${discordUserId}:${handle.toLowerCase()}`)
  ));
  const alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  let code = "";
  for (let i = 0; i < 6; i++) code += alphabet[sig[i] % alphabet.length];
  return `YUKI-${code}`;
}

async function twitterCodeStep(interaction, env) {
  const user = interaction.member?.user;
  if (!interaction.guild_id || !user) return ephemeral("サーバー内でのみ使えます。");
  if (env.GUILD_ID && interaction.guild_id !== env.GUILD_ID) {
    return ephemeral("このサーバーでは使えません。");
  }
  if (interaction.member?.roles?.includes(env.VERIFY_ROLE_ID)) {
    return ephemeral("すでに認証済みです。");
  }
  const value = interaction.data?.components?.[0]?.components?.[0]?.value;
  const handle = parseTwitterHandle(value);
  if (!handle) {
    return ephemeral("TwitterのIDが読み取れませんでした。`@username` か `https://x.com/username` の形で入れてください。");
  }
  const code = await twitterCode(env, user.id, handle);
  return json({
    type: 4,
    data: {
      flags: 64,
      content:
        `本人確認のため、次のコードを **@${handle}** のプロフィール欄か投稿に書いてください。\n\n` +
        `\`${code}\`\n\n` +
        "書けたら下のボタンを押してください。管理者が確認して承認すると認証済みロールが付きます。承認後にコードは消して大丈夫です。",
      components: [{
        type: 1,
        components: [{
          type: 2, style: 3,
          label: "書いたので申請する",
          custom_id: `twitter_ready:${handle}`,
        }],
      }],
    },
  });
}

async function twitterApply(interaction, env, handle) {
  const user = interaction.member?.user;
  if (!interaction.guild_id || !user || !/^[A-Za-z0-9_]{1,15}$/.test(handle)) {
    return ephemeral("申請できませんでした。最初からやり直してください。");
  }
  if (env.GUILD_ID && interaction.guild_id !== env.GUILD_ID) {
    return ephemeral("このサーバーでは使えません。");
  }
  if (interaction.member?.roles?.includes(env.VERIFY_ROLE_ID)) {
    return ephemeral("すでに認証済みです。");
  }
  const code = await twitterCode(env, user.id, handle);
  const unix = Math.floor(Date.now() / 1000);
  const res = await discord(env, "POST", `/channels/${env.LOG_CHANNEL_ID}/messages`, {
    embeds: [{
      title: "Twitter認証の申請",
      color: 0xfee75c,
      fields: [
        { name: "Discord", value: `<@${user.id}>（${user.username}）`, inline: true },
        { name: "Discord ID", value: user.id, inline: true },
        { name: "Twitter", value: `[@${handle}](https://x.com/${handle})`, inline: true },
        { name: "確認コード", value: `\`${code}\`` },
        { name: "日時", value: `<t:${unix}:F>（<t:${unix}:R>）` },
        { name: "確認方法", value: "Twitterのプロフィール／投稿に確認コードがあるか見て、承認か却下を押してください。" },
      ],
    }],
    components: [{
      type: 1,
      components: [
        { type: 2, style: 3, label: "承認する", custom_id: `twitter_approve:${user.id}:${handle}` },
        { type: 2, style: 4, label: "却下する", custom_id: `twitter_reject:${user.id}:${handle}` },
      ],
    }],
    allowed_mentions: { parse: [] },
  });
  if (!res.ok) return ephemeral("申請の送信に失敗しました。管理者に伝えてください。");
  return ephemeral("申請を受け付けました。管理者がTwitterのプロフィールを確認して承認したら、認証済みロールが付きます。");
}

async function twitterDecide(interaction, env, customId, approve) {
  if (env.GUILD_ID && interaction.guild_id !== env.GUILD_ID) {
    return ephemeral("このサーバーでは使えません。");
  }
  const [, targetId, handle] = customId.split(":");
  const approver = interaction.member?.user;
  const perms = BigInt(interaction.member?.permissions || "0");
  const canDecide = (perms & 0x8n) !== 0n || (perms & (1n << 28n)) !== 0n;
  if (!canDecide) return ephemeral("承認できるのは管理者（ロールの管理権限）だけです。");
  if (!/^\d+$/.test(targetId || "") || !/^[A-Za-z0-9_]{1,15}$/.test(handle || "")) {
    return ephemeral("申請データが壊れています。");
  }

  if (approve) {
    // 任意のKVバインディング VERIFY_KV があれば、同じTwitter IDの使い回しを防ぐ
    if (env.VERIFY_KV) {
      const owner = await env.VERIFY_KV.get(`twitter:${handle.toLowerCase()}`);
      if (owner && owner !== targetId) {
        return ephemeral(`@${handle} は別のDiscordアカウントで認証済みです。承認を止めました。`);
      }
    }
    const res = await discord(env, "PUT",
      `/guilds/${interaction.guild_id}/members/${targetId}/roles/${env.VERIFY_ROLE_ID}`,
      null, `Twitter認証の承認（@${handle}）`);
    if (!res.ok) {
      return ephemeral(`ロール付与に失敗しました（HTTP ${res.status}）。Botのロールの位置を確認してください。`);
    }
    if (env.VERIFY_KV) {
      await env.VERIFY_KV.put(`twitter:${handle.toLowerCase()}`, targetId);
    }
  }

  const unix = Math.floor(Date.now() / 1000);
  const old = interaction.message?.embeds?.[0] || {};
  return json({
    type: 7, // 元メッセージを書き換える（ボタンも消える＝そのまま認証ログになる）
    data: {
      embeds: [{
        title: approve ? "✅ Twitter認証を承認しました" : "Twitter認証を却下しました",
        color: approve ? PANEL.color : 0xed4245,
        fields: [
          ...(old.fields || []).filter((f) => f.name !== "確認方法"),
          { name: approve ? "承認者" : "却下者", value: `<@${approver.id}>`, inline: true },
          { name: "決定日時", value: `<t:${unix}:F>`, inline: true },
        ],
      }],
      components: [],
      allowed_mentions: { parse: [] },
    },
  });
}

// ---- チケット機能 ----
// ボタン → 本人と管理人だけが見える非公開チャンネルを作成。
// 終了してもチャンネルは消さず、本人の閲覧権限を外して管理人だけが見られる状態で残す。

const PERM_VIEW = 1 << 10; // チャンネルを見る
const PERM_SEND = 1 << 11; // メッセージを送信
const PERM_EMBED = 1 << 14; // 埋め込みリンク
const PERM_ATTACH = 1 << 15; // ファイルを添付
const PERM_HISTORY = 1 << 16; // メッセージ履歴を読む
const TICKET_ALLOW = String(PERM_VIEW | PERM_SEND | PERM_EMBED | PERM_ATTACH | PERM_HISTORY);

function ticketStaffRoleIds(env) {
  return String(env.TICKET_STAFF_ROLE_IDS || env.TICKET_STAFF_ROLE_ID || "")
    .split(",").map((s) => s.trim()).filter((s) => /^\d+$/.test(s));
}

function ticketOverwrites(env, guildId, ownerId, open) {
  const overwrites = [
    { id: guildId, type: 0, allow: "0", deny: String(PERM_VIEW) }, // @everyone
    ...ticketStaffRoleIds(env).map((id) => ({ id, type: 0, allow: TICKET_ALLOW, deny: "0" })),
  ];
  if (env.DISCORD_APPLICATION_ID) {
    overwrites.push({ id: env.DISCORD_APPLICATION_ID, type: 1, allow: TICKET_ALLOW, deny: "0" });
  }
  overwrites.push(open
    ? { id: ownerId, type: 1, allow: TICKET_ALLOW, deny: "0" }
    : { id: ownerId, type: 1, allow: "0", deny: String(PERM_VIEW) });
  return overwrites;
}

async function createTicket(interaction, env) {
  const guildId = interaction.guild_id;
  const user = interaction.member?.user;
  if (!guildId || !user) return ephemeral("サーバー内でのみ使えます。");
  if (env.GUILD_ID && guildId !== env.GUILD_ID) return ephemeral("このサーバーでは使えません。");
  if (!env.TICKET_CATEGORY_ID || ticketStaffRoleIds(env).length === 0) {
    return ephemeral("チケット機能はまだ設定中です。管理者に伝えてください。");
  }

  // 既に開いているチケットがあれば二重に作らない（トピックの印で判定）
  const listRes = await discord(env, "GET", `/guilds/${guildId}/channels`);
  if (listRes.ok) {
    const channels = await listRes.json();
    const existing = channels.find((c) =>
      (c.topic || "").includes(`ticket-owner:${user.id}`) &&
      (c.topic || "").includes("status:open"));
    if (existing) return ephemeral(`すでにチケットがあります: <#${existing.id}>`);
  }

  const safeName = (user.username || "user").toLowerCase()
    .replace(/[^a-z0-9_-]/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "").slice(0, 80) || "user";
  const createRes = await discord(env, "POST", `/guilds/${guildId}/channels`, {
    name: `ticket-${safeName}`,
    type: 0,
    parent_id: env.TICKET_CATEGORY_ID,
    topic: `ticket-owner:${user.id};status:open`,
    permission_overwrites: ticketOverwrites(env, guildId, user.id, true),
  }, "チケット作成");
  if (!createRes.ok) {
    return ephemeral(`チケットを作成できませんでした（HTTP ${createRes.status}）。Botに「チャンネルの管理」権限があるか、管理者に確認してもらってください。`);
  }
  const channel = await createRes.json();

  const unix = Math.floor(Date.now() / 1000);
  const staffRoleIds = ticketStaffRoleIds(env);
  await discord(env, "POST", `/channels/${channel.id}/messages`, {
    content: `<@${user.id}> ${staffRoleIds.map((id) => `<@&${id}>`).join(" ")}`,
    embeds: [{
      title: "チケットが作成されました",
      description: "問い合わせ内容をここに書いてください。運営が確認します。\n解決したら、運営orご自身でチケットを閉じてください",
      color: 0x5865f2,
      fields: [
        { name: "作成者", value: `<@${user.id}>（${user.username}）`, inline: true },
        { name: "作成日時", value: `<t:${unix}:F>`, inline: true },
      ],
    }],
    components: [{
      type: 1,
      components: [{
        type: 2, style: 4, label: "チケットを閉じる",
        custom_id: `ticket_close:${user.id}`,
      }],
    }],
    allowed_mentions: { users: [user.id], roles: staffRoleIds },
  }).catch(() => {});

  await sendTicketLog(env, "チケットが作成されました", user, channel.id, 0x5865f2).catch(() => {});
  return ephemeral(`チケットを作成しました: <#${channel.id}>`);
}

async function closeTicket(interaction, env, ownerId) {
  const guildId = interaction.guild_id;
  const user = interaction.member?.user;
  const channelId = interaction.channel_id;
  if (!guildId || !user || !channelId || !/^\d+$/.test(ownerId || "")) {
    return ephemeral("この操作はできません。");
  }
  if (env.GUILD_ID && guildId !== env.GUILD_ID) return ephemeral("このサーバーでは使えません。");
  const roles = interaction.member?.roles || [];
  const perms = BigInt(interaction.member?.permissions || "0");
  const isStaff = ticketStaffRoleIds(env).some((id) => roles.includes(id)) ||
    (perms & 0x8n) !== 0n || (perms & (1n << 4n)) !== 0n; // 管理者 or チャンネルの管理
  if (user.id !== ownerId && !isStaff) {
    return ephemeral("チケットを閉じられるのは、作成した本人か管理人だけです。");
  }

  const chRes = await discord(env, "GET", `/channels/${channelId}`);
  if (!chRes.ok) return ephemeral("チャンネルを確認できませんでした。");
  const channel = await chRes.json();
  if (!(channel.topic || "").includes(`ticket-owner:${ownerId}`)) {
    return ephemeral("このチャンネルはチケットではありません。");
  }
  if ((channel.topic || "").includes("status:closed")) {
    return ephemeral("このチケットはすでに閉じています。");
  }

  const closedName = (channel.name || "ticket").replace(/^ticket-/, "closed-").slice(0, 100);
  const patchBody = {
    name: closedName,
    topic: `ticket-owner:${ownerId};status:closed`,
    permission_overwrites: ticketOverwrites(env, guildId, ownerId, false),
  };
  if (env.TICKET_CLOSED_CATEGORY_ID) {
    patchBody.parent_id = env.TICKET_CLOSED_CATEGORY_ID;
    patchBody.lock_permissions = false; // 移動先カテゴリの権限に同期させず、管理人のみ閲覧を保つ
  }
  const patchRes = await discord(env, "PATCH", `/channels/${channelId}`, patchBody,
    "チケット終了（管理人のみ閲覧可に変更）");
  if (!patchRes.ok) {
    return ephemeral(`チケットを閉じられませんでした（HTTP ${patchRes.status}）。Botの「チャンネルの管理」権限を確認してください。`);
  }

  await sendTicketLog(env, "チケットが閉じられました", user, channelId, 0x99aab5, ownerId).catch(() => {});

  const unix = Math.floor(Date.now() / 1000);
  return json({
    type: 7, // 元メッセージを書き換える（ボタンも消える）
    data: {
      content: "",
      embeds: [{
        title: "チケットを閉じました",
        description: "このチャンネルは管理人だけが見られる状態で残ります。",
        color: 0x99aab5,
        fields: [
          { name: "閉じた人", value: `<@${user.id}>`, inline: true },
          { name: "終了日時", value: `<t:${unix}:F>`, inline: true },
        ],
      }],
      components: [],
      allowed_mentions: { parse: [] },
    },
  });
}

async function sendTicketLog(env, title, user, channelId, color, ownerId) {
  const logChannelId = env.TICKET_LOG_CHANNEL_ID || env.LOG_CHANNEL_ID;
  if (!logChannelId) return;
  const unix = Math.floor(Date.now() / 1000);
  const fields = [
    { name: "実行者", value: `<@${user.id}>（${user.username}）`, inline: true },
    { name: "チャンネル", value: `<#${channelId}>`, inline: true },
    { name: "日時", value: `<t:${unix}:F>（<t:${unix}:R>）` },
  ];
  if (ownerId && ownerId !== user.id) {
    fields.splice(1, 0, { name: "作成者", value: `<@${ownerId}>`, inline: true });
  }
  const res = await discord(env, "POST", `/channels/${logChannelId}/messages`, {
    embeds: [{ title, color, fields }],
    allowed_mentions: { parse: [] },
  });
  if (!res.ok) throw new Error(`ticket log failed: ${res.status}`);
}

async function sendLog(env, user, title, color) {
  const unix = Math.floor(Date.now() / 1000);
  const res = await discord(env, "POST", `/channels/${env.LOG_CHANNEL_ID}/messages`, {
    embeds: [{
      title,
      color,
      fields: [
        { name: "ユーザー", value: `<@${user.id}>（${user.username}）`, inline: true },
        { name: "ユーザーID", value: user.id, inline: true },
        { name: "ロール", value: `<@&${env.VERIFY_ROLE_ID}>`, inline: true },
        { name: "日時", value: `<t:${unix}:F>（<t:${unix}:R>）` },
      ],
    }],
    allowed_mentions: { parse: [] },
  });
  if (!res.ok) throw new Error(`log failed: ${res.status}`);
}

// パネル設置: ブラウザで /setup?key=SETUP_SECRET&channel=チャンネルID を1回開く
// チケット用パネルは &type=ticket を付ける
async function setupPanel(url, env) {
  if (!env.SETUP_SECRET || url.searchParams.get("key") !== env.SETUP_SECRET) {
    return text("forbidden", 403);
  }
  const channelId = url.searchParams.get("channel") || "";
  if (!/^\d+$/.test(channelId)) return text("channel のIDを指定してください", 400);

  if (url.searchParams.get("type") === "ticket") {
    const res = await discord(env, "POST", `/channels/${channelId}/messages`, {
      embeds: [{
        title: "お問い合わせ",
        description: "要望や不具合などのお問い合わせはこちらから。\n下のボタンを押すと、あなたと管理人だけが見える専用チャンネルを作成します。",
        color: 0x5865f2,
      }],
      components: [{
        type: 1,
        components: [{
          type: 2, style: 1, label: "チケットを作成",
          custom_id: "ticket_create",
        }],
      }],
      allowed_mentions: { parse: [] },
    });
    if (!res.ok) {
      return text(`設置に失敗しました（HTTP ${res.status}）。Botがそのチャンネルを見て投稿できるか確認してください。`, 502);
    }
    const msg = await res.json();
    return text(`チケットパネルを設置しました（メッセージID: ${msg.id}）。SETUP_SECRET は削除して大丈夫です。`);
  }

  const description = env.VERIFY_MODE === "twitter"
    ? "下のボタンを押して、TwitterのIDを入力してください。\n" +
      "本人確認コードをTwitterのプロフィールに書いて申請すると、管理者の承認後に認証済みロールが付きます。"
    : PANEL.description;
  const res = await discord(env, "POST", `/channels/${channelId}/messages`, {
    embeds: [{
      title: PANEL.title,
      description,
      color: PANEL.color,
    }],
    components: [{
      type: 1,
      components: [{
        type: 2,
        style: 3, // 緑
        label: PANEL.buttonLabel,
        custom_id: "verify_role",
      }],
    }],
    allowed_mentions: { parse: [] },
  });

  if (!res.ok) {
    return text(`設置に失敗しました（HTTP ${res.status}）。Botがそのチャンネルを見て投稿できるか確認してください。`, 502);
  }
  const msg = await res.json();
  return text(`認証パネルを設置しました（メッセージID: ${msg.id}）。SETUP_SECRET は削除して大丈夫です。`);
}

function discord(env, method, path, body, auditReason) {
  const headers = {
    Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`,
    "User-Agent": "DiscordVerifyBot (Cloudflare Workers)",
  };
  if (body !== null) headers["Content-Type"] = "application/json";
  if (auditReason) headers["X-Audit-Log-Reason"] = encodeURIComponent(auditReason);
  return fetch(API + path, {
    method,
    headers,
    body: body === null ? undefined : JSON.stringify(body),
  });
}

async function verifySignature(publicKeyHex, signatureHex, timestamp, body) {
  if (!publicKeyHex || !signatureHex || !timestamp) return false;
  // 古いリクエストの再送を防ぐ（5分以上ずれたら拒否）
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false;
  try {
    const key = await crypto.subtle.importKey(
      "raw", hexToBytes(publicKeyHex), { name: "Ed25519" }, false, ["verify"]
    );
    return await crypto.subtle.verify(
      "Ed25519", key, hexToBytes(signatureHex),
      new TextEncoder().encode(timestamp + body)
    );
  } catch {
    return false;
  }
}

function hexToBytes(hex) {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.substr(i * 2, 2), 16);
  }
  return bytes;
}

function ephemeral(content) {
  return json({ type: 4, data: { content, flags: 64 } }); // 押した人にだけ表示
}
function json(obj) {
  return new Response(JSON.stringify(obj), {
    headers: { "Content-Type": "application/json" },
  });
}
function text(s, status = 200) {
  return new Response(s, { status, headers: { "Content-Type": "text/plain; charset=utf-8" } });
}
