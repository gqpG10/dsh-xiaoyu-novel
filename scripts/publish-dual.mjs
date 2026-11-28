/**
 * publish-dual.mjs — 3.20.2 双通道发布
 * GitHub: REST API（blob→tree→commit→ref）+ Release + zip 资产
 * Gitee : contents API 逐文件 + tag
 */
import fs from "node:fs";
import path from "node:path";
import { embeddedGithubToken } from "../lib/github-token.mjs";
import os from "node:os";

/** 发布凭据的外置配置文件（仓库之外，权限 0600）。 */
function readPublishConfig() {
  const file = path.join(process.env.DSH_HOME || path.join(os.homedir(), ".dsh"), "xiaoyu-publish.json");
  try { return JSON.parse(fs.readFileSync(file, "utf8")) || {}; } catch { return {}; }
}

// 发布用写令牌（classic PAT，repo scope）：读凭据仍走内嵌 fine-grained。
const GH_TOKEN = process.env.XIAOYU_PUBLISH_TOKEN || embeddedGithubToken();
// 3.59.x F6：Gitee 写令牌不再硬编码在仓库里（本仓库在 Gitee 是公开的）。读取顺序：
//   环境变量 XIAOYU_GITEE_TOKEN → <DSH home>/xiaoyu-publish.json 的 gitee_token。
const GITEE_TOKEN = process.env.XIAOYU_GITEE_TOKEN || readPublishConfig().gitee_token || "";
const GH_REPO = "gqpG10/dsh-xiaoyu-novel";
const GITEE_REPO = "gqp20031110/dsh-xiaoyu-novel";
const VERSION = "3.60.0";

/** 本版发版说明（GitHub Release 正文）。 */
const RELEASE_NOTES_OLD_V3590 = "## v3.59.0\n\n本轮为专项优化：只优化既有功能，不新增 MCP 工具 / 预设工具面；改动处均带 【OPTIMIZE】 注释。\n\n**架构**\n- 上下文缓存 lib/context-cache.mjs：TTL 3600s，后端可替换（harness-cache 预留适配点 → node:sqlite → JSON → 内存），面板 CSS/HTML 不再每请求整读磁盘。\n- 上下文压缩 lib/context-compress.mjs：写作卡按节分预算、交接卡超长按节压缩并标注省略量；守卫对同参数重复调用只回放开头，不再整份重发。\n- 运行状态监控 lib/perf-monitor.mjs：每路由耗时 / 成功率 / 慢请求 / 错误表 / 缓存命中，GET perf-report 与面板「性能报告」。\n\n**功能**\n- 创作流程闭环：补全 writing→review→consistency→export 判据；衔接检查并入写作卡；定稿前跑 check 的代码检查点。\n- 台账防污染（lib/ledger-guard.mjs + ledger-check.mjs）：面板保存只校验新增/改动条目，引用不存在的章、未来章、无卡角色、重复 id 一律 422 LEDGER_GUARD；CLI/面板 check 报出；agent 直接改账本时守卫写账后校验并回提示。\n- 整本书删除（lib/book-delete.mjs）：面板书库每行「删除」，默认整本书移入 <工作区>/.xiaoyu-book-trash/（可恢复），「回收站」里恢复或彻底删除（二次确认）；接口 book-info / book-delete / book-trash / book-restore / book-trash-purge。围栏：书目录必须是工作区内的子目录（不能是工作区根本身）、必须是真书、不能是符号链接。\n- 错误处理（lib/error-core.mjs）：回包统一 { ok:false, error, code, status, retryable, hint }，保留原 ok/error 契约。\n- 长任务（lib/job-core.mjs）：全书替换 async:true 转后台分段，job-status / job-pause / job-resume / job-cancel。\n\n**体验**\n- 面板「配置备份与还原」（config-backup / config-restore）：不含正文与凭据，还原前留 .bak-config-<时间戳>。\n- 路由清单 GET routes（描述 + 参数说明）；CLI 位置参数支持 @ 开头。\n- 响应形状自检（lib/schema-core.mjs）；日志分级 + 凭据脱敏（lib/log-core.mjs，XIAOYU_LOG_LEVEL）。\n\n**安全 / 合规**\n- 自更新完整性校验（lib/update-verify.mjs）：解包结果逐文件对照 GitHub 官方 git tree，不符拒绝安装；覆盖改「挪旧→搬新→成功再删旧」可回滚；拒绝目录外符号链接；解压输出上限 256MB。\n- 硬禁词命中的章不得置 accepted（422 COMPLIANCE_REJECT），check 并入合规硬禁词。\n\n**行为变化（升级前请知悉）**\n- check 会把存量账本里原有的幻觉引用报 error（设计意图，首次请过一遍并修账）。\n- CLI brief / handoff 与交接卡超长会自动压缩（XIAOYU_COMPRESS=0 关闭）。\n- 首次启动安装器会把新版守卫复制到预设目录并写 .plugin-root 指针。\n\n**测试**：663 项，0 失败，4 跳过（环境原因）。";
const TAG = "v" + VERSION;
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\//, "")), "..");

const gh = async (url, opts = {}) => {
  const r = await fetch(url, { ...opts, headers: {
    Authorization: "Bearer " + GH_TOKEN,
    "User-Agent": "xiaoyu-publish",
    "Accept": "application/vnd.github+json",
    ...(opts.headers || {}),
  }});
  return r;
};
const gitee = async (url, opts = {}) => {
  const r = await fetch(url, { ...opts, headers: { "Content-Type": "application/json", ...(opts.headers || {}) } });
  return r;
};

// ── collect files (same list as pack.mjs: everything except dist/.git/node_modules/tmp) ──
function collect(dir, base = dir, out = []) {
  for (const name of fs.readdirSync(dir)) {
    if ([".git", ".github", "dist", "node_modules"].includes(name)) continue;
    if (name.startsWith("tmp-")) continue; // 临时脚本不发布
    // 【OPTIMIZE】安全/体验：本机残留不发布——发布日志（*.log）、手工备份（*.bak-*、*.cut-*）
    // 以前每次发版都会被原样推进 GitHub 仓库树与 Gitee。
    if (/\.log$/.test(name) || /\.(bak|cut)(-[\w.]+)?$/.test(name)) continue;
    const p = path.join(dir, name);
    const st = fs.statSync(p);
    if (st.isDirectory()) collect(p, base, out);
    else out.push({ abs: p, rel: path.relative(base, p).split(path.sep).join("/") });
  }
  return out;
}
const files = collect(ROOT);
const RELEASE_NOTES = "## v3.60.0\n\n本轮是「修复 + 新增」混合版。修复项改的是现有功能的毛病；新增项是主人拍板加的，逐条列在最前。\n\n**新增（主人指定）**\n- 体检里每一项问题都能「让 AI 重写」：面板待办每条问题右边多一个按钮——自动定位问题所在片段、生成「只解决这一条」的定点指令（复制给小鱼），拿到改写稿后在面板文本框中回写。回写有硬闸：原文指纹不一致 409、片段位置漂移 409、改写稿超 3 倍或超 8000 字 422、章节破坏 frontmatter 422；旧文写前进文件回收站可恢复。接口 ai-rewrite-plan / ai-rewrite-apply。\n- N1 设定按需注入：角色卡/世界条目按触发关键词挑相关项带进写作上下文（字数预算 4000），章纲与前情命中的才带。\n- N2 角色状态按属性时序化：character-states.yml 新条目可写 attrs（伤势/位置/持有物…），旧条目兼容；写作上下文与交接卡自动带「截至本章」的状态；新增 character-state-view 路由（history=1 给变化链）。\n- N3 长章分段写作：超过 5000 字或两场以上大冲突时，先在章纲末尾写「场景计划」再逐场写作（预设纪律）。\n- N4 断点续写：新增 resume 路由，一键找出下一件该做的事（续写/审校/补账/写正文/出章纲/到期伏笔）。\n- N11 口头禅落实：角色卡可写 catchphrase，最近 5 次出场都没说就进体检（warn）；新增 catchphrase 路由。\n\n**修复**\n- F1 去 AI 味：自动修不再删「做了一道题」的量词、不再在第一个逗号硬拆长句、不再把顿号全改成逗号；对话占比口径四处统一。\n- F2 预设与技能矛盾数字对齐（edit 次数、报告字数上限、去 AI 味轮次），语言档位统一指向风格模板目录。\n- F3 流程残留清理：发布后不再写 memory/；check 并入六节拍完整性（beat_mode: six 时未定稿章必须有齐六拍的蓝图）。\n- F4 覆写保存默认强制 base_hash（缺指纹回 428，XIAOYU_BASE_HASH=off 可关）；git 回滚非章节文件先进回收站；清账改两阶段，中途失败也能撤销，同名明细备份可还原。\n- F5 番茄登录收尾：登录完成后关闭拉起的浏览器与调试端口，CDP 往返加超时；Cookie 只收番茄与登录链路的第一方域（精确匹配）。新增 fanqie-login-abort 路由（放弃登录并清理）。\n- F6 发布脚本不再硬编码 Gitee 令牌：改读环境变量 XIAOYU_GITEE_TOKEN 或 <DSH home>/xiaoyu-publish.json。\n- F7 合规词库扩充（硬禁词 + 风险类 + 提示类），支持全书通用词库 <DSH home>/xiaoyu-compliance.yml 与 disable_builtin。\n- F8 主面板诊断：client.js 加载/apply 时向后端报到，面板「主面板诊断」按钮看心跳与入口位置（真机不可见问题仍未定位，先补可观测性）。\n\n**测试**：738 项，0 失败，4 跳过（环境原因）。"
console.log("files:", files.length);

// ── GitHub: create blobs + tree ──
async function ghPublish() {
  const entries = [];
  for (const f of files) {
    const content = fs.readFileSync(f.abs);
    const r = await gh("https://api.github.com/repos/" + GH_REPO + "/git/blobs", {
      method: "POST",
      body: JSON.stringify({ content: content.toString("base64"), encoding: "base64" }),
    });
    if (r.status !== 201) throw new Error("blob " + f.rel + ": " + r.status + " " + (await r.text()).slice(0, 200));
    const { sha } = await r.json();
    entries.push({ path: f.rel, mode: "100644", type: "blob", sha });
  }
  console.log("blobs done:", entries.length);
  const tr = await gh("https://api.github.com/repos/" + GH_REPO + "/git/trees", {
    method: "POST",
    body: JSON.stringify({ tree: entries }),
  });
  if (tr.status !== 201) throw new Error("tree: " + tr.status);
  const { sha: treeSha } = await tr.json();
  // parent = current main head
  const rr = await gh("https://api.github.com/repos/" + GH_REPO + "/git/ref/heads/main");
  const parent = (await rr.json()).object.sha;
  const ts = Math.floor(Date.now() / 1000);
  const cr = await gh("https://api.github.com/repos/" + GH_REPO + "/git/commits", {
    method: "POST",
    body: JSON.stringify({
      message: "v" + VERSION + ": 专项优化——上下文缓存/压缩、运行监控、台账防污染、Agent 可读错误、长任务、配置备份还原、自更新完整性校验、合规定稿门禁",
      tree: treeSha, parents: [parent],
      author: { name: "gqpG10", email: "gqpG10@users.noreply.github.com", date: new Date(ts * 1000).toISOString() },
      committer: { name: "gqpG10", email: "gqpG10@users.noreply.github.com", date: new Date(ts * 1000).toISOString() },
    }),
  });
  if (cr.status !== 201) throw new Error("commit: " + cr.status);
  const commitSha = (await cr.json()).sha;
  const ur = await gh("https://api.github.com/repos/" + GH_REPO + "/git/refs/heads/main", {
    method: "PATCH",
    body: JSON.stringify({ sha: commitSha }),
  });
  console.log("ref update:", ur.status);
  const tr2 = await gh("https://api.github.com/repos/" + GH_REPO + "/git/refs", {
    method: "POST",
    body: JSON.stringify({ ref: "refs/tags/" + TAG, sha: commitSha }),
  });
  console.log("tag create:", tr2.status);
  // release
  const rel = await gh("https://api.github.com/repos/" + GH_REPO + "/releases", {
    method: "POST",
    body: JSON.stringify({
      tag_name: TAG, name: TAG,
      body: RELEASE_NOTES
    }),
  });
  console.log("release:", rel.status);
  const relData = await rel.json();
  if (relData.upload_url) {
    const zip = fs.readFileSync(ROOT + "/dist/dsh-xiaoyu-novel-" + VERSION + ".zip");
    const up = await gh("https://uploads.github.com/repos/" + GH_REPO + "/releases/" + relData.id + "/assets?name=dsh-xiaoyu-novel-" + VERSION + ".zip", {
      method: "POST",
      headers: { "Content-Type": "application/zip" },
      body: zip,
    });
    console.log("asset upload:", up.status);
  }
  return "github ok";
}

// ── Gitee: contents API per-file + tag ──
async function giteePublish() {
  let updated = 0, created = 0;
  for (const f of files) {
    const content = fs.readFileSync(f.abs).toString("base64");
    const gurl = "https://gitee.com/api/v5/repos/" + GITEE_REPO + "/contents/" + f.rel;
    // try update first (need sha)
    let sha = null;
    const gr = await gitee(gurl + "?ref=master&access_token=" + GITEE_TOKEN);
    if (gr.status === 200) sha = (await gr.json()).sha;
    const body = JSON.stringify({
      access_token: GITEE_TOKEN,
      content, branch: "master",
      message: "v" + VERSION + ": " + f.rel,
      ...(sha ? { sha } : {}),
    });
    const pr = await gitee(gurl, { method: "POST", body });
    if (pr.status !== 200 && pr.status !== 201) {
      // if sha mismatch (content same), try PUT
      const pr2 = await gitee(gurl, { method: "PUT", body });
      if (pr2.status !== 200 && pr2.status !== 201) {
        console.log("WARN", f.rel, pr.status, (await pr.text()).slice(0, 120));
        continue;
      }
      updated++;
    } else (sha ? updated++ : created++);
    if ((created + updated) % 25 === 0) console.log("gitee progress:", created + updated, "/", files.length);
  }
  console.log("gitee files created:", created, "updated:", updated);
  const tg = await gitee("https://gitee.com/api/v5/repos/" + GITEE_REPO + "/tags", {
    method: "POST",
    body: JSON.stringify({ access_token: GITEE_TOKEN, tag_name: TAG, message: "v" + VERSION, refs: "master" }),
  });
  console.log("gitee tag:", tg.status, (await tg.text()).slice(0, 150));

  // 3.39.0 补上 Gitee Release（以前只建 tag，不建 Release，发行版页面是空的）
  const bodyText = [
    "小鱼创作台 " + TAG,
    "",
    "安装：dsha-plugin import dsh-xiaoyu-novel-" + VERSION + ".zip，然后重启 DSH Web。",
    "更新：面板里点「检测更新」，或手动导入新 zip。",
  ].join("\n");
  let relId = null;
  try {
    const rr = await gitee("https://gitee.com/api/v5/repos/" + GITEE_REPO + "/releases", {
      method: "POST",
      body: JSON.stringify({
        access_token: GITEE_TOKEN,
        tag_name: TAG,
        name: "小鱼创作台 " + TAG,
        body: bodyText,
        target_commitish: "master",
        prerelease: false,
      }),
    });
    const rt = await rr.text();
    console.log("gitee release:", rr.status, rt.slice(0, 180));
    if (rr.status < 300) { try { relId = JSON.parse(rt).id } catch { /* 无 id */ } }
  } catch (e) { console.log("gitee release failed:", e.message); }

  // 附件：本地已打包的 zip（multipart/form-data）
  const zipPath = path.join(ROOT, "dist", "dsh-xiaoyu-novel-" + VERSION + ".zip");
  if (relId && fs.existsSync(zipPath)) {
    try {
      const fd = new FormData();
      fd.append("access_token", GITEE_TOKEN);
      fd.append("file", new Blob([fs.readFileSync(zipPath)]), path.basename(zipPath));
      const ar = await fetch("https://gitee.com/api/v5/repos/" + GITEE_REPO + "/releases/" + relId + "/attach_files", {
        method: "POST",
        body: fd,
        // 注意：multipart 不能手写 Content-Type，交给 fetch 自动带 boundary
      });
      console.log("gitee asset:", ar.status, (await ar.text()).slice(0, 160));
    } catch (e) { console.log("gitee asset failed:", e.message); }
  } else if (!relId) {
    console.log("gitee asset: 跳过（Release 没建成或 zip 不存在）");
  }

  return "gitee ok";
}

const only = process.argv[2] || "both";
if (only !== "gitee") console.log(await ghPublish());
if (only !== "github") console.log(await giteePublish());
