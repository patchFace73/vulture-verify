#!/usr/bin/env bash
# 通用确定性验收引擎（零项目硬编码，项目专属目录/配额/豁免/构建命令统一位于同目录 scripts/project.sh）
# 支持 4 种模式：
#   bash scripts/verify.sh                        -> 全量门禁 + 安全重建 artifacts/verify/ + project_quick + project_full + 写入全量通过印章
#   bash scripts/verify.sh --quick                -> 全量门禁 + 保留现有 artifacts/verify/ + 仅 project_quick（编码内循环提速）
#   bash scripts/verify.sh --audit [--base <ref>] -> 100% 零磁盘写入只读门禁、跨提交审计与全量印章核验（供终审用）
#   bash scripts/verify.sh --init-docs            -> 100% 零磁盘写入立项契约完整性、双水位线配额与脱敏密钥校验
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

INIT_DOCS_ONLY=0
AUDIT_ONLY=0
QUICK_MODE=0
BASE_REF="HEAD"
EXPLICIT_BASE=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    --init-docs) INIT_DOCS_ONLY=1; shift ;;
    --audit)     AUDIT_ONLY=1; shift ;;
    --quick)     QUICK_MODE=1; shift ;;
    --base)
      [ "$#" -ge 2 ] || { printf '错误: --base 需要指定基准 commit 或分支名\n' >&2; exit 2; }
      BASE_REF="$2"; EXPLICIT_BASE=1; shift 2
      ;;
    --base=*)
      BASE_REF="${1#--base=}"; EXPLICIT_BASE=1; shift
      ;;
    *)
      printf '用法: bash scripts/verify.sh [--init-docs] [--audit] [--quick] [--base <commit>]\n' >&2
      exit 2
      ;;
  esac
done

READ_ONLY_MODE=0
if [ "$INIT_DOCS_ONLY" -eq 1 ] || [ "$AUDIT_ONLY" -eq 1 ]; then
  READ_ONLY_MODE=1
fi

VERIFY_FINISHED=0
TMP_WORK="$(mktemp -d)"
on_exit() {
  local rc=$?
  rm -rf "$TMP_WORK"
  if [ "$rc" -eq 0 ] && [ "$VERIFY_FINISHED" -ne 1 ]; then
    printf '\n❌ [VERIFY FAILED] 检测到脚本未跑完全程便异常提前退出 (exit 0 逃逸拦截)！严禁在 scripts/project.sh 或校验函数中调用 exit 0。\n' >&2
    exit 1
  fi
}
trap on_exit EXIT

fail() {
  printf '\n❌ [VERIFY FAILED] %s\n' "$1" >&2
  exit 1
}

FAIL_COUNT=0
record_fail() {
  FAIL_COUNT=$((FAIL_COUNT + 1))
  printf '\n❌ [GATE ISSUE #%d] %s\n' "$FAIL_COUNT" "$1" >&2
}

[ -f "$ROOT/scripts/project.sh" ] || fail "缺少项目配置文件 scripts/project.sh！"

HAS_GIT_REPO=0
HAS_GIT_BASE=0
if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  HAS_GIT_REPO=1
  if git rev-parse --verify "${BASE_REF}^{commit}" >/dev/null 2>&1; then
    HAS_GIT_BASE=1
  elif [ "$EXPLICIT_BASE" -eq 1 ]; then
    fail "--base 指定的基准提交 '${BASE_REF}' 不存在！"
  fi
elif [ "$EXPLICIT_BASE" -eq 1 ]; then
  fail "--base 仅可在 Git 仓库中使用！"
fi

compute_code_stamp() {
  local files=()
  if [ "$HAS_GIT_REPO" -eq 1 ]; then
    while IFS= read -r -d '' f; do
      case "$f" in
        docs/HANDOFF.md|docs/PLAN.md) ;;
        *) [ -f "$f" ] && files+=("$f") ;;
      esac
    done < <(git ls-files -z --cached --others --exclude-standard | LC_ALL=C sort -z -u)
  else
    while IFS= read -r -d '' f; do
      local rel="${f#./}"
      case "$rel" in
        docs/HANDOFF.md|docs/PLAN.md) ;;
        *) files+=("$rel") ;;
      esac
    done < <(find . -type f -not -path './.git/*' -not -path './artifacts/*' -not -path './node_modules/*' -print0 | LC_ALL=C sort -z -u)
  fi
  if [ "${#files[@]}" -eq 0 ]; then
    printf 'empty-repo\n'
  else
    sha256sum -- "${files[@]}" | sha256sum | awk '{print $1}'
  fi
}

# 0. 次级 Git Worktree 环境隔离：默认不共享主仓 .env（防并行任务误连生产库/刷付费 API；仅非只读模式且显式设 VERIFY_SHARE_ENV=1 时桥接）
if [ "$READ_ONLY_MODE" -eq 0 ] && [ "$HAS_GIT_REPO" -eq 1 ] && [ "${VERIFY_SHARE_ENV:-0}" = "1" ]; then
  GIT_DIR="$(cd "$(git rev-parse --git-dir)" && pwd)"
  COMMON_DIR="$(cd "$(git rev-parse --git-common-dir)" && pwd)"
  if [ "$GIT_DIR" != "$COMMON_DIR" ]; then
    MAIN_ROOT="$(dirname "$COMMON_DIR")"
    for envf in .env .env.local; do
      [ ! -e "$ROOT/$envf" ] && [ -f "$MAIN_ROOT/$envf" ] && ln -s "$MAIN_ROOT/$envf" "$ROOT/$envf"
    done
  fi
fi

# 1. 准备产物目录（--audit 与 --init-docs 保持 100% 零磁盘写入；全量模式清理前严格校验非外部软链并清除含隐藏文件在内的旧产物）
if [ -L "$ROOT/artifacts" ] || [ -L "$ROOT/artifacts/verify" ]; then
  fail "安全拦截：artifacts 或 artifacts/verify 不允许为软链接，防止清理时误删外部目录文件！"
fi
if [ "$READ_ONLY_MODE" -eq 0 ]; then
  mkdir -p "$ROOT/artifacts/verify" "$ROOT/artifacts/dogfood" "$ROOT/artifacts/private"
  if [ "$QUICK_MODE" -eq 0 ]; then
    find "$ROOT/artifacts/verify" -mindepth 1 -delete
  fi
fi

# 2. 必选核心契约文档存在性与非空硬校验（仅 DESIGN.md 允许无 UI 项目删除）
for req_doc in "AGENTS.md" "docs/PRD.md" "docs/HANDOFF.md" "docs/SPEC.md" "docs/PLAN.md" "docs/RUNBOOK.md"; do
  if [ ! -f "$req_doc" ]; then
    record_fail "缺少必选核心契约文档: ${req_doc}！严禁删除核心契约文件（老仓收编缺骨架请先从 0_template/docs/ 拷入）。"
  elif [ -z "$(tr -d '[:space:]' < "$req_doc")" ]; then
    record_fail "必选核心契约文档为空文件: ${req_doc}！严禁清空契约文件。"
  fi
done

REGISTERED_BUDGETS=""
RUNTIME_BUDGET_SPECS=""
GATE_EXCEPTIONS=""
FRESH_EXCEPTIONS=""
MIGRATION_DIRS=("server/migrations")
E2E_DIRS=("e2e")

check_doc_budget() {
  local file="$1" warn="$2" max="$3" advice="$4"
  REGISTERED_BUDGETS="${REGISTERED_BUDGETS}"$'\n'"${file}"
  RUNTIME_BUDGET_SPECS="${RUNTIME_BUDGET_SPECS}"$'\n'"${file}:${warn}:${max}"
  if [ -f "$file" ]; then
    local lines
    lines="$(wc -l < "$file" | tr -d ' ')"
    if [ "$lines" -gt "$max" ]; then
      record_fail "[DOC BUDGET EXCEEDED] ${file} 当前 ${lines} 行 > 当前批准上限 ${max} 行（软告警线 ${warn} 行）。
  🛑 强制扩容审批协议（严禁为凑行数偷删有效契约，更严禁未获用户批准私自改大配额！）：
  1) 先自查是否存在历史流水账或冗余废话（建议：${advice}）；
  2) 若确属项目规模正常增长，请调用交互提问工具（可与本轮其他需审批项合并为 1 张卡片）向用户提交【行数扩容审批】；
  3) 获批后上调 scripts/project.sh 配额表对应上限，并在同行末尾新增：# approved YYYY-MM-DD: <扩容原因>。"
    elif [ "$lines" -gt "$warn" ]; then
      printf '⚠️  [LINE WARN] %s 当前 %s 行（软告警线 %s 行 / 当前批准上限 %s 行），请留意保持精炼。\n' "$file" "$lines" "$warn" "$max"
    fi
  fi
}

allow_exception() {
  local etype="$1" target="${2#./}"
  target="${target%/}"
  case "$etype" in
    path|e2e_skip|e2e_prune|migration_edit|secret_fixture) ;;
    *)
      record_fail "allow_exception 类型非法: ${etype}（仅支持 path / e2e_skip / e2e_prune / migration_edit / secret_fixture）"
      return 0
      ;;
  esac
  if [ "$etype" = "secret_fixture" ]; then
    case "$(basename "$target")" in
      .env|.env.*|*.pem|*.key|*.p12|*.pfx)
        record_fail "严禁对 ${target} 登记 secret_fixture 豁免！真实密钥与私钥必须只存放在未被 Git 跟踪的 .env 中。"
        return 0
        ;;
    esac
  fi
  GATE_EXCEPTIONS="${GATE_EXCEPTIONS}"$'\n'"${etype}:${target}"
}

has_exception() {
  local key="$1:${2#./}"
  key="${key%/}"
  case $'\n'"$GATE_EXCEPTIONS"$'\n' in
    *$'\n'"$key"$'\n'*) return 0 ;;
    *) return 1 ;;
  esac
}

has_fresh_exception() {
  local key="$1:${2#./}"
  key="${key%/}"
  case $'\n'"$FRESH_EXCEPTIONS"$'\n' in
    *$'\n'"$key"$'\n'*) return 0 ;;
    *) return 1 ;;
  esac
}

# 加载项目专属声明与函数定义
# shellcheck source=/dev/null
source "$ROOT/scripts/project.sh"

for std_doc in "AGENTS.md" "docs/HANDOFF.md" "docs/PRD.md" "DESIGN.md" "docs/PLAN.md" "docs/RUNBOOK.md" "docs/SPEC.md"; do
  case $'\n'"$REGISTERED_BUDGETS"$'\n' in
    *$'\n'"$std_doc"$'\n'*) ;;
    *) record_fail "scripts/project.sh 中缺少标准文档配额声明: check_doc_budget \"${std_doc}\" ...（严禁删除基础配额条目）！" ;;
  esac
done

# 2.5 校验 scripts/project.sh 静态顶层语句与运行期注册双向集合相等（彻底封死嵌套注入与死分支伪造）
HAS_BASE_CFG=0
BASE_CFG_TMP="$TMP_WORK/base_project.sh"
: > "$BASE_CFG_TMP"
if [ "$HAS_GIT_BASE" -eq 1 ]; then
  if git cat-file -e "${BASE_REF}:scripts/project.sh" 2>/dev/null; then
    HAS_BASE_CFG=1
    git show "${BASE_REF}:scripts/project.sh" > "$BASE_CFG_TMP"
  elif git cat-file -e "${BASE_REF}:scripts/verify.sh" 2>/dev/null; then
    HAS_BASE_CFG=1
    git show "${BASE_REF}:scripts/verify.sh" > "$BASE_CFG_TMP"
  fi
fi

rc_audit=0
GATE_AUDIT_OUT="$(
  awk -v has_head="$HAS_BASE_CFG" '
    function norm(s) { sub(/^\.\//, "", s); sub(/\/$/, "", s); return s }
    function parse_approval(line,   idx) { idx = index(line, "# approved "); return idx > 0 ? substr(line, idx) : "" }
    function valid_app(app) { return (app ~ /^# approved 20[0-9][0-9]-[0-9][0-9]-[0-9][0-9]: [^[:space:]]+/) }
    function parse_array_items(line, kind,   c, n, i, item) {
      c = line; sub(/#.*$/, "", c); n = split(c, arr_q, "\"")
      for (i = 2; i <= n; i += 2) { item = norm(arr_q[i]); if (item != "") printf "%s\t%s\n", kind, item }
    }
    FILENAME == ARGV[1] {
      if (/^MIGRATION_DIRS[[:space:]]*=/) parse_array_items($0, "OLD_MIG_DIR")
      else if (/^E2E_DIRS[[:space:]]*=/)  parse_array_items($0, "OLD_E2E_DIR")
      else if (/^check_doc_budget[[:space:]]+/) {
        split($0, q, "\""); f = q[2]; split(q[3], nums, " ")
        old_b_exists[f] = 1; old_warn[f] = nums[1] + 0; old_max[f] = nums[2] + 0; old_b_app[f] = parse_approval($0)
        if (old_b_app[f] != "") used_old_app[old_b_app[f]] = "budget:" f
      } else if (/^allow_exception[[:space:]]+/) {
        split($0, q, "\""); et = q[2]; tg = norm(q[4]); k = et ":" tg
        old_e_exists[k] = 1; old_e_app[k] = parse_approval($0)
        if (old_e_app[k] != "") used_old_app[old_e_app[k]] = "exc:" k
      }
      next
    }
    /^check_doc_budget[[:space:]]+/ {
      split($0, q, "\""); f = q[2]; split(q[3], nums, " ")
      cur_b_exists[f] = 1; cw = nums[1] + 0; cm = nums[2] + 0; ca = parse_approval($0)
      printf "SEEN_BUDGET\t%s:%d:%d\n", f, cw, cm
      if (has_head == 1) {
        if ((f in old_b_exists) && (cm > old_max[f] || cw > old_warn[f])) {
          if (!valid_app(ca) || ca == old_b_app[f] || ((ca in used_old_app) && used_old_app[ca] != ("budget:" f))) {
            printf "ERR\t文档配额 %s 被调高 (%d/%d -> %d/%d)，但同行缺少本次新增的用户审批记录（# approved YYYY-MM-DD: 原因）\n", f, old_warn[f], old_max[f], cw, cm
          } else {
            printf "BUDGET\t%s (%d -> %d) %s\n", f, old_max[f], cm, ca
          }
        } else if (!(f in old_b_exists)) {
          if (!valid_app(ca) || (ca in used_old_app)) {
            printf "ERR\t新增自定义文档配额 %s (%d/%d)，但缺少本次新增的用户审批记录（# approved YYYY-MM-DD: 原因）\n", f, cw, cm
          } else {
            printf "BUDGET\t%s (new -> %d) %s\n", f, cm, ca
          }
        }
      } else if (ca != "") {
        if (!valid_app(ca)) printf "ERR\t文档配额 %s 的审批注释格式非法（须为 # approved YYYY-MM-DD: 原因）\n", f
        else printf "BUDGET\t%s (init -> %d) %s\n", f, cm, ca
      }
    }
    /^allow_exception[[:space:]]+/ {
      split($0, q, "\""); et = q[2]; tg = norm(q[4]); k = et ":" tg; ca = parse_approval($0)
      if (!valid_app(ca)) {
        printf "ERR\t门禁豁免 allow_exception \"%s\" \"%s\" 缺少合规的用户审批留痕（# approved YYYY-MM-DD: 原因）\n", et, tg
      } else if (has_head == 1) {
        if (!(k in old_e_exists)) {
          if (ca in used_old_app) {
            printf "ERR\t门禁豁免 allow_exception \"%s\" \"%s\" 复用了历史旧审批记录，严禁串改豁免目标！\n", et, tg
          } else {
            printf "SEEN_EXC\t%s\n", k; printf "EXC\t[%s] %s — %s\n", et, tg, ca; printf "FRESH\t%s\n", k
          }
        } else {
          printf "SEEN_EXC\t%s\n", k
          if (ca != old_e_app[k]) { printf "EXC\t[%s] %s — %s\n", et, tg, ca; printf "FRESH\t%s\n", k }
        }
      } else {
        printf "SEEN_EXC\t%s\n", k; printf "EXC\t[%s] %s — %s\n", et, tg, ca; printf "FRESH\t%s\n", k
      }
    }
    END {
      if (has_head == 1) {
        for (f in old_b_exists) if (!(f in cur_b_exists)) printf "ERR\t文档配额条目 %s 被擅自删除或注释\n", f
      }
    }
  ' "$BASE_CFG_TMP" "$ROOT/scripts/project.sh"
)" || rc_audit=$?

AUDITED_EXCEPTIONS=""
AUDITED_BUDGET_SPECS=""
OLD_MIG_DIRS=()
OLD_E2E_DIRS=()

if [ "$rc_audit" -ne 0 ]; then
  record_fail "scripts/project.sh 语法解析异常 (awk exit=${rc_audit})！"
elif [ -n "$GATE_AUDIT_OUT" ]; then
  while IFS=$'\t' read -r tag msg; do
    case "$tag" in
      ERR)         record_fail "scripts/project.sh 审批校验未通过: ${msg}" ;;
      BUDGET)      printf '📋 [BUDGET UPDATED vs %s] 请核对文档配额审批项: %s\n' "$BASE_REF" "$msg" ;;
      EXC)         printf '📋 [EXCEPTION APPROVED vs %s] 请核对门禁豁免审批项: %s\n' "$BASE_REF" "$msg" ;;
      FRESH)       FRESH_EXCEPTIONS="${FRESH_EXCEPTIONS}"$'\n'"${msg}" ;;
      SEEN_EXC)    AUDITED_EXCEPTIONS="${AUDITED_EXCEPTIONS}"$'\n'"${msg}" ;;
      SEEN_BUDGET) AUDITED_BUDGET_SPECS="${AUDITED_BUDGET_SPECS}"$'\n'"${msg}" ;;
      OLD_MIG_DIR) OLD_MIG_DIRS+=("$msg") ;;
      OLD_E2E_DIR) OLD_E2E_DIRS+=("$msg") ;;
    esac
  done <<< "$GATE_AUDIT_OUT"
fi

# 双向集合相等校验：运行期实际执行项 <=> 顶格静态审计项
while IFS= read -r rt_exc; do
  [ -z "$rt_exc" ] && continue
  case $'\n'"$AUDITED_EXCEPTIONS"$'\n' in
    *$'\n'"$rt_exc"$'\n'*) ;;
    *) record_fail "检测到 scripts/project.sh 存在未经顶层静态审批的 allow_exception 调用 (${rt_exc})！" ;;
  esac
done <<< "$GATE_EXCEPTIONS"
while IFS= read -r au_exc; do
  [ -z "$au_exc" ] && continue
  case $'\n'"$GATE_EXCEPTIONS"$'\n' in
    *$'\n'"$au_exc"$'\n'*) ;;
    *) record_fail "检测到 scripts/project.sh 中顶格 allow_exception (${au_exc}) 未在运行期实际生效（严禁置于死分支）！" ;;
  esac
done <<< "$AUDITED_EXCEPTIONS"
GATE_EXCEPTIONS="$AUDITED_EXCEPTIONS"

while IFS= read -r rt_b; do
  [ -z "$rt_b" ] && continue
  case $'\n'"$AUDITED_BUDGET_SPECS"$'\n' in
    *$'\n'"$rt_b"$'\n'*) ;;
    *) record_fail "检测到 scripts/project.sh 存在未经顶层静态审批的 check_doc_budget 调用 (${rt_b})！" ;;
  esac
done <<< "$RUNTIME_BUDGET_SPECS"
while IFS= read -r au_b; do
  [ -z "$au_b" ] && continue
  case $'\n'"$RUNTIME_BUDGET_SPECS"$'\n' in
    *$'\n'"$au_b"$'\n'*) ;;
    *) record_fail "检测到 scripts/project.sh 中顶格 check_doc_budget (${au_b}) 未在运行期实际生效（严禁置于死分支）！" ;;
  esac
done <<< "$AUDITED_BUDGET_SPECS"

# 拦截清空 MIGRATION_DIRS=() / E2E_DIRS=() 逃避历史迁移与测试删除检查
if [ "$HAS_GIT_BASE" -eq 1 ]; then
  for old_md in "${OLD_MIG_DIRS[@]}"; do
    if git ls-tree -r --name-only "$BASE_REF" -- "$old_md" 2>/dev/null | grep -qvE '(^|/)\.gitkeep$'; then
      found_md=0
      for cur_md in "${MIGRATION_DIRS[@]}"; do [ "${cur_md%/}" = "$old_md" ] && found_md=1; done
      if [ "$found_md" -eq 0 ] && ! has_fresh_exception "migration_edit" "$old_md"; then
        record_fail "检测到 scripts/project.sh 擅自移除了含历史迁移的受保护目录 MIGRATION_DIRS: ${old_md}！"
        MIGRATION_DIRS+=("$old_md")
      fi
    fi
  done

  for old_ed in "${OLD_E2E_DIRS[@]}"; do
    if git ls-tree -r --name-only "$BASE_REF" -- "$old_ed" 2>/dev/null | grep -qvE '(^|/)\.gitkeep$'; then
      found_ed=0
      for cur_ed in "${E2E_DIRS[@]}"; do [ "${cur_ed%/}" = "$old_ed" ] && found_ed=1; done
      if [ "$found_ed" -eq 0 ] && ! has_fresh_exception "e2e_prune" "$old_ed"; then
        record_fail "检测到 scripts/project.sh 擅自移除了含验收用例的受保护目录 E2E_DIRS: ${old_ed}！"
        E2E_DIRS+=("$old_ed")
      fi
    fi
  done
fi

if [ -d "docs/specs" ]; then
  while IFS= read -r -d '' sf; do
    case "$sf" in
      docs/specs/*.md)
        if [ ! -f "$sf" ]; then
          record_fail "docs/specs/ 下只允许平铺 *.md 普通文件，发现违规目录或特殊条目: ${sf}"
        else
          case $'\n'"$REGISTERED_BUDGETS"$'\n' in
            *$'\n'"$sf"$'\n'*) ;;
            *) check_doc_budget "$sf" 220 300 "子模块契约建议聚焦单一域；确需扩容请弹窗申请在 scripts/project.sh 登记专属上限" ;;
          esac
        fi
        ;;
      *)
        record_fail "docs/specs/ 下只允许平铺 *.md 子模块契约文件，发现违规条目: ${sf}"
        ;;
    esac
  done < <(find docs/specs -mindepth 1 -print0)
fi

# 3. 目录白名单与根目录野生文件阻断
if [ -d "docs" ]; then
  while IFS= read -r -d '' entry; do
    base="$(basename "$entry")"
    case "$base" in
      PRD.md|HANDOFF.md|SPEC.md|PLAN.md|RUNBOOK.md|specs|archive) ;;
      *)
        if ! has_exception "path" "docs/${base}"; then
          record_fail "docs/ 下发现未授权条目: docs/${base}！
  - 若是 AI 过程总结或旧废稿：请移入 docs/archive/，单次任务只准原地覆写 docs/PLAN.md；
  - 若确属面向人类用户的正式开源文档/手册/原有权威设计目录：请弹卡向用户申请（可与同轮其他项合并为 1 张卡），获批后在 scripts/project.sh 登记 allow_exception \"path\" \"docs/${base}\" # approved YYYY-MM-DD: <用途>。"
        fi
        ;;
    esac
  done < <(find docs -mindepth 1 -maxdepth 1 -print0)
fi

while IFS= read -r -d '' rf; do
  base="$(basename "$rf")"
  [ "$base" = "logo.png" ] || [ "$base" = "favicon.ico" ] && continue
  case "$base" in
    SUMMARY.md|NOTES.md|TODO.md|REPORT.md|PRODUCT.md|*.log)
      record_fail "仓库根目录发现违规临时总结文档或日志: ${base}！过程日志与产物归 artifacts/verify/。"
      ;;
    *.png|*.jpg|*.jpeg|*.webp|*.gif|*.mp4|*.webm)
      if ! has_exception "path" "${base}"; then
        record_fail "仓库根目录发现未授权媒体文件: ${base}！
  - 若是自动测试截图或探索录屏：必须移入 artifacts/verify/ 或 artifacts/dogfood/；
  - 若确属 README 正式展示配图/演示动图：请弹卡获批后在 scripts/project.sh 登记 allow_exception \"path\" \"${base}\" # approved YYYY-MM-DD: <用途>。"
      fi
      ;;
  esac
done < <(find . -mindepth 1 -maxdepth 1 -type f -print0)

# 全仓递归发现所有 Playwright 与 Vitest 配置文件（覆盖 ts/js/mjs/cjs/mts/cts，同步纳入 GATE_PATHS）
TEST_CONFIGS=()
if [ "$HAS_GIT_REPO" -eq 1 ]; then
  while IFS= read -r -d '' tcfg; do
    [ -f "$tcfg" ] && TEST_CONFIGS+=("$tcfg")
  done < <(git ls-files -z --cached --others --exclude-standard -- \
    '*playwright*.config.ts' '*playwright*.config.js' '*playwright*.config.mjs' '*playwright*.config.cjs' '*playwright*.config.mts' '*playwright*.config.cts' \
    '*vitest*.config.ts' '*vitest*.config.js' '*vitest*.config.mjs' '*vitest*.config.cjs' '*vitest*.config.mts' '*vitest*.config.cts')
else
  while IFS= read -r -d '' tcfg; do
    TEST_CONFIGS+=("${tcfg#./}")
  done < <(find . -type f \( -name '*playwright*.config.*' -o -name '*vitest*.config.*' \) -not -path './node_modules/*' -not -path './.git/*' -print0)
fi

# 4. 跨提交历史迁移防回改（兼容 Drizzle _journal.json 追加）与 E2E 防洗绿门禁
if [ "$HAS_GIT_BASE" -eq 1 ]; then
  GATE_PATHS=("scripts/verify.sh" "scripts/project.sh")
  for tcfg in "${TEST_CONFIGS[@]}"; do GATE_PATHS+=("$tcfg"); done

  for mdir in "${MIGRATION_DIRS[@]}"; do
    [ -z "$mdir" ] && continue
    GATE_PATHS+=("$mdir")
    if [ -d "$mdir" ] || git cat-file -e "${BASE_REF}:${mdir}" 2>/dev/null; then
      MIG_DIFF_ALL="$( { git -c core.quotepath=false diff --name-status "$BASE_REF" -- "$mdir"; git -c core.quotepath=false diff --cached --name-status "$BASE_REF" -- "$mdir"; } 2>/dev/null | sort -u )"
      HAS_NEW_MIG=0
      if printf '%s\n' "$MIG_DIFF_ALL" | awk -F'\t' '$1 ~ /^A/ && $2 !~ /\/meta\// {found=1} END{exit !found}'; then
        HAS_NEW_MIG=1
      fi
      while IFS=$'\t' read -r status mpath _rest; do
        [ -z "${status:-}" ] && continue
        if [ "$status" = "M" ] && [ "$HAS_NEW_MIG" -eq 1 ]; then
          case "$mpath" in
            */meta/_journal.json)
              if [ -f "$mpath" ] && awk '
                function collect_tags(line,   s, m) {
                  s = line
                  while (match(s, /"tag"[[:space:]]*:[[:space:]]*"[^"]+"/)) {
                    m = substr(s, RSTART, RLENGTH); gsub(/[[:space:]]/, "", m)
                    if (is_old) old_tags[m] = 1; else cur_tags[m] = 1
                    s = substr(s, RSTART + RLENGTH)
                  }
                }
                FILENAME == ARGV[1] { is_old = 1; collect_tags($0); next }
                { is_old = 0; collect_tags($0) }
                END { for (t in old_tags) if (!(t in cur_tags)) exit 1; exit 0 }
              ' <(git show "${BASE_REF}:${mpath}" 2>/dev/null) "$mpath"; then
                continue
              fi
              ;;
          esac
        fi
        if ! has_fresh_exception "migration_edit" "$mpath"; then
          record_fail "检测到相对于基准 (${BASE_REF}) 修改/删除历史迁移文件: ${mpath} (${status})！
  - 若该数据库已上线/已发版：严禁回改历史迁移！表结构变更只能递增编号新增迁移文件；
  - 若当前处于【尚未上线发版的本地探索原型期】且希望合并/重置初始表结构：请弹卡向用户确认允许重置本地库，获批后在本轮 scripts/project.sh 登记一次性豁免 allow_exception \"migration_edit\" \"${mpath}\" # approved YYYY-MM-DD: <原因>。"
        fi
      done < <( printf '%s\n' "$MIG_DIFF_ALL" | awk -F'\t' 'NF>=2 && $1 !~ /^A/ {print $1 "\t" $2}' | sort -u )
    fi
  done

  for edir in "${E2E_DIRS[@]}"; do
    [ -z "$edir" ] && continue
    GATE_PATHS+=("$edir")
  done

  # 同时保护 E2E_DIRS 目录下所有文件，以及全仓任意位置的已跟踪标准测试文件（*.test.* / *.spec.* / *_test.go / test_*.py / *_test.py）
  PRUNED_TESTS="$TMP_WORK/pruned_tests.txt"
  : > "$PRUNED_TESTS"
  for edir in "${E2E_DIRS[@]}"; do
    [ -z "$edir" ] && continue
    if [ -d "$edir" ] || git cat-file -e "${BASE_REF}:${edir}" 2>/dev/null; then
      { git -c core.quotepath=false diff --name-status "$BASE_REF" -- "$edir"; git -c core.quotepath=false diff --cached --name-status "$BASE_REF" -- "$edir"; } 2>/dev/null | awk -F'\t' '$1 ~ /^[DR]/ {print $1 "\t" $2}' >> "$PRUNED_TESTS" || true
    fi
  done
  { git -c core.quotepath=false diff --name-status "$BASE_REF"; git -c core.quotepath=false diff --cached --name-status "$BASE_REF"; } 2>/dev/null | awk -F'\t' '$1 ~ /^[DR]/ && $2 ~ /(^|\/)([^\/]+\.(test|spec)\.[^\/]+|[^\/]+_test\.go|test_[^\/]+\.py|[^\/]+_test\.py)$/ {print $1 "\t" $2}' >> "$PRUNED_TESTS" || true

  while IFS=$'\t' read -r status epath _rest; do
    [ -z "${status:-}" ] && continue
    if ! has_fresh_exception "e2e_prune" "$epath"; then
      record_fail "检测到相对于基准 (${BASE_REF}) 删除或移走已锁定的测试文件: ${epath} (${status})！
  严禁为绕过红灯擅自删测试！若确因产品需求变更正式淘汰该旧功能用例，请弹卡获批后在本轮 scripts/project.sh 登记一次性豁免 allow_exception \"e2e_prune\" \"${epath}\" # approved YYYY-MM-DD: <淘汰原因>。"
    fi
  done < <(sort -u "$PRUNED_TESTS")

  GATE_TOUCHED="$( {
    git -c core.quotepath=false diff --name-only "$BASE_REF" -- "${GATE_PATHS[@]}"
    git -c core.quotepath=false diff --cached --name-only "$BASE_REF" -- "${GATE_PATHS[@]}"
    { git -c core.quotepath=false diff --name-only "$BASE_REF"; git -c core.quotepath=false diff --cached --name-only "$BASE_REF"; } | awk '/(^|\/)([^\/]+\.(test|spec)\.[^\/]+|[^\/]+_test\.go|test_[^\/]+\.py|[^\/]+_test\.py)$/ {print $0}'
  } 2>/dev/null | sort -u )"
  if [ -n "$GATE_TOUCHED" ]; then
    printf '⚠️  [GATE DIFF NOTICE vs %s] 触及验收门禁或测试文件（终审与监工必查未私自削弱既有断言）：%s\n' "$BASE_REF" "$(echo "$GATE_TOUCHED" | tr '\n' ' ')"
  fi
fi

# 静态拦截 scripts/project.sh 校验函数体内的 cmd1 && cmd2 串联（Bash set -e 函数中非末尾 && 链左侧失败会被静默吞掉导致假绿）
if awk '
  /^[[:space:]]*(project_quick|project_full)[[:space:]]*\(\)[[:space:]]*\{/ { in_fn = 1; next }
  in_fn && /^\}/ { in_fn = 0; next }
  in_fn {
    line = $0
    sub(/^[[:space:]]+/, "", line)
    if (line ~ /^#/ || line == "") next
    if (line ~ /^(if|elif|while)[[:space:]]/) next
    sub(/[[:space:]]+#.*$/, "", line)
    if (line ~ /&&/) { printf "  scripts/project.sh:%d: %s\n", FNR, $0; bad = 1 }
  }
  END { exit !bad }
' "$ROOT/scripts/project.sh" >&2; then
  record_fail "scripts/project.sh 的校验函数内检测到 '&&' 串联命令！在 Bash set -e 多行函数中，非末尾 'cmd1 && cmd2' 左侧失败不会中断函数而会导致假绿，请拆分为每行一条独立命令。"
fi

# 精准拦截直接赋值 retries: 2 / retry: 3、三元左支 ? 2 : 0、三元右支 ? 0 : 2，且绝不跨逗号误杀 { retries: 0, timeout: 5000 }
RETRY_ONLY_AWK='/^[[:space:]]*(\/\/|#($|[^\[!]))/{next} /((^|[^A-Za-z0-9_])(retries|retry)[[:space:]]*[:=][[:space:]]*[1-9]|(^|[^A-Za-z0-9_])(retries|retry)[[:space:]]*[:=][^#,;\}\)\n]*\?[[:space:]]*[1-9]|(^|[^A-Za-z0-9_])(retries|retry)[[:space:]]*[:=][^#,;\}\)\n]*\?[^#,;\}\)\n]*:[[:space:]]*[1-9]|(^|[^A-Za-z0-9_])(test|it|describe|suite|context)\.only[[:space:]]*\()/{print FILENAME ":" FNR ":" $0; found=1} END{exit !found}'
# 精准拦截 JS/TS、Pytest、Go、Rust (#[ignore])、Kotlin/JUnit (@Disabled/@Ignore) 跳过测试（零误杀 iter().skip(1)）
SKIP_TEST_AWK='/^[[:space:]]*(\/\/|#($|[^\[!]))/{next} /((^|[^A-Za-z0-9_])(test|it|describe|suite|context)\.(skip|todo|fixme)[[:space:]]*\(|(^|[^A-Za-z0-9_])(xit|xdescribe|xtest)[[:space:]]*\(|@pytest\.mark\.(skip|skipif|xfail)|pytest\.(skip|xfail)[[:space:]]*\(|@unittest\.skip|(^|[^A-Za-z0-9_])t\.Skip(Now|f)?[[:space:]]*\(|#\[[[:space:]]*ignore([[:space:]\(=]|])|@(Disabled|Ignore)([^A-Za-z0-9_]|$))/{print FILENAME ":" FNR ":" $0; found=1} END{exit !found}'

for tcfg in "${TEST_CONFIGS[@]}"; do
  if awk "$RETRY_ONLY_AWK" "$tcfg" >&2; then
    record_fail "检测到 ${tcfg} 配置了 retry/retries > 0！严禁靠全局重试掩盖偶发竞态故障（此项属工程底线，不允许申请豁免；偶发红灯请用 /dig 查根因）。"
  fi
done

# 收集 E2E_DIRS 与全仓所有标准命名单测/集成测试文件，统一做空文件、retries > 0 / .only() 与未审批 skip 拦截
CANDIDATE_TEST_FILES="$TMP_WORK/candidate_tests.txt"
: > "$CANDIDATE_TEST_FILES"
for edir in "${E2E_DIRS[@]}"; do
  [ -d "$edir" ] || continue
  while IFS= read -r -d '' ef; do
    [ "$(basename "$ef")" = ".gitkeep" ] && continue
    printf '%s\n' "${ef#./}" >> "$CANDIDATE_TEST_FILES"
  done < <(find "$edir" -type f -print0)
done
if [ "$HAS_GIT_REPO" -eq 1 ]; then
  git -c core.quotepath=false ls-files --cached --others --exclude-standard | awk '/(^|\/)([^\/]+\.(test|spec)\.[^\/]+|[^\/]+_test\.go|test_[^\/]+\.py|[^\/]+_test\.py)$/ {print $0}' >> "$CANDIDATE_TEST_FILES"
else
  find . -type f -not -path './.git/*' -not -path './artifacts/*' -not -path './node_modules/*' | sed 's|^\./||' | awk '/(^|\/)([^\/]+\.(test|spec)\.[^\/]+|[^\/]+_test\.go|test_[^\/]+\.py|[^\/]+_test\.py)$/ {print $0}' >> "$CANDIDATE_TEST_FILES"
fi

while IFS= read -r rel_ef; do
  [ -z "$rel_ef" ] || [ ! -f "$rel_ef" ] && continue
  if [ ! -s "$rel_ef" ]; then
    record_fail "发现空的测试文件: ${rel_ef}！严禁清空测试洗绿（此项不允许豁免）。"
    continue
  fi
  case "$rel_ef" in
    *.ts|*.tsx|*.js|*.jsx|*.mjs|*.cjs|*.mts|*.cts|*.py|*.go|*.rs|*.sh|*.java|*.kt) ;;
    *) continue ;;
  esac
  if [ -z "$(LC_ALL=C tr -d '[:space:]\0' < "$rel_ef")" ]; then
    record_fail "发现仅含空白字符的空壳测试文件: ${rel_ef}！严禁清空测试洗绿（此项不允许豁免）。"
    continue
  fi
  if awk "$RETRY_ONLY_AWK" "$rel_ef" >&2; then
    record_fail "测试文件 (${rel_ef}) 检测到 retry/retries > 0 或 .only()！严禁靠重试掩盖竞态故障或漏跑套件（此项属工程底线，不允许申请豁免；偶发红灯请用 /dig 查根因）。"
  fi
  if ! has_exception "e2e_skip" "$rel_ef" && awk "$SKIP_TEST_AWK" "$rel_ef" >&2; then
    record_fail "测试文件 (${rel_ef}) 检测到未获批准的跳过标记（skip/todo/fixme/t.Skip/#[ignore]/@Disabled）！
  - 若是业务功能尚未修好：严禁跳过测试洗绿，请回去修复实现代码；
  - 若确因测试依赖真机 USB 硬件/专有运行环境需条件跳过：请弹卡获批后在 scripts/project.sh 登记 allow_exception \"e2e_skip\" \"${rel_ef}\" # approved YYYY-MM-DD: <硬件/环境条件说明>。"
  fi
done < <(LC_ALL=C sort -u "$CANDIDATE_TEST_FILES")

# 5. 全仓递归 .env* 防入库校验 + 工作区与 Git 暂存区双路脱敏密钥扫描（严禁向终端/上下文打印密钥明文！）
if [ "$HAS_GIT_REPO" -eq 1 ]; then
  TRACKED_ENV="$(git -c core.quotepath=false ls-files | awk -F/ '$NF ~ /^\.env(\..+)?$/ && $NF !~ /\.example$/ {print $0}')"
  if [ -n "$TRACKED_ENV" ]; then
    printf '%s\n' "$TRACKED_ENV" >&2
    record_fail "检测到环境变量文件 (.env*) 被纳入 Git 跟踪！所有真实密钥与私钥只准存放在未入库的 .env 中（示例模板请命名为 *.example），请执行 git rm --cached 移除（此项绝对禁止豁免）。"
  fi
fi

SECRET_REGEX='(-----BEGIN ([A-Z0-9]+ )*PRIVATE KEY( BLOCK)?-----|ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}|sk-(proj-|ant-)?[A-Za-z0-9_-]{24,}|AIza[0-9A-Za-z_-]{35}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{20,})'
REDACT_AWK='
  function classify(s) {
    if (s ~ /PRIVATE KEY/) return "PRIVATE_KEY_HEADER"
    if (s ~ /ghp_|github_pat_/) return "GITHUB_TOKEN"
    if (s ~ /sk-(proj-|ant-)?/) return "API_SECRET_KEY"
    if (s ~ /AIza/) return "GOOGLE_API_KEY"
    if (s ~ /AKIA/) return "AWS_ACCESS_KEY"
    if (s ~ /xox[baprs]-/) return "SLACK_TOKEN"
    return "SECRET_PATTERN"
  }
  match($0, /:[0-9]+:/) {
    fp = substr($0, 1, RSTART - 1)
    ln = substr($0, RSTART + 1, RLENGTH - 2)
    body = substr($0, RSTART + RLENGTH)
    if (("secret_fixture:" fp) in exc_map) next
    printf "  [%s] %s:%s — 命中疑似凭据类型: %s（明文已脱敏隐藏，请本地打开该行核验）\n", src_label, fp, ln, classify(body)
    hit = 1
  }
  END { exit !hit }
'

SCAN_FILES=()
if [ "$HAS_GIT_REPO" -eq 1 ]; then
  while IFS= read -r -d '' f; do
    [ "$f" != "scripts/verify.sh" ] && [ -f "$f" ] && ! has_exception "secret_fixture" "$f" && SCAN_FILES+=("$f")
  done < <(git ls-files -z --cached --others --exclude-standard)
else
  while IFS= read -r -d '' f; do
    rel_f="${f#./}"
    ! has_exception "secret_fixture" "$rel_f" && SCAN_FILES+=("$rel_f")
  done < <(find . -type f -not -path './.git/*' -not -path './artifacts/*' -not -path './node_modules/*' -not -name '.env' \( -not -name '.env.*' -o -name '*.example' \) -not -path './scripts/verify.sh' -print0)
fi

SECRET_HIT=0
if [ "${#SCAN_FILES[@]}" -gt 0 ]; then
  rc=0
  grep -IHnE -e "$SECRET_REGEX" -- "${SCAN_FILES[@]}" < /dev/null > "$TMP_WORK/wt-secret.raw" || rc=$?
  if [ "$rc" -eq 0 ]; then
    awk -v src_label="工作区" "$REDACT_AWK" "$TMP_WORK/wt-secret.raw" >&2 || true
    SECRET_HIT=1
  elif [ "$rc" -ne 1 ]; then
    record_fail "工作区密钥扫描执行异常 (grep exit=${rc})，请检查文件名或读取权限。"
  fi
fi

# 同步扫描 Git 暂存区（Index），防止暂存了含密钥版本后仅在工作区删掉却直接提交泄露
if [ "$HAS_GIT_REPO" -eq 1 ]; then
  rc_idx=0
  git -c core.quotepath=false grep -IHnE -e "$SECRET_REGEX" --cached -- . ':!scripts/verify.sh' > "$TMP_WORK/idx-secret.raw" 2>/dev/null || rc_idx=$?
  if [ "$rc_idx" -eq 0 ]; then
    if awk -v src_label="Git暂存区" -v exc_list="$GATE_EXCEPTIONS" '
      BEGIN { n = split(exc_list, a, "\n"); for (i = 1; i <= n; i++) if (a[i] != "") exc_map[a[i]] = 1 }
    '"$REDACT_AWK" "$TMP_WORK/idx-secret.raw" >&2; then
      SECRET_HIT=1
    fi
  fi
fi

if [ "$SECRET_HIT" -eq 1 ]; then
  record_fail "检测到疑似密钥或私钥（明文已自动脱敏隐藏，切勿将真实密钥粘贴到聊天上下文中）！
  - 若是真实密钥、Token 或私钥：必须移入未入库的 .env（若已暂存请执行 git reset/git checkout 清理暂存区；绝对禁止对真密钥申请豁免！）；
  - 仅当本地打开对应文件:行号确认为【单元测试/文档中的假样本 Fixture】时：请弹卡报出【文件路径:行号 + 凭据类型】请用户本地核验批准，获批后在 scripts/project.sh 登记 allow_exception \"secret_fixture\" \"<文件路径>\" # approved YYYY-MM-DD: <假样本说明>。"
fi

if [ "$FAIL_COUNT" -gt 0 ]; then
  printf '\n❌ [VERIFY FAILED] 共发现 %d 项门禁违规（已一次性完整列出；凡需用户审批的条目请合并为 1 张提问卡片统一请示）！\n' "$FAIL_COUNT" >&2
  exit 1
fi

HISTORY_LABEL="vs ${BASE_REF}"
[ "$HAS_GIT_BASE" -eq 0 ] && HISTORY_LABEL="no-git-history"

if [ "$INIT_DOCS_ONLY" -eq 1 ]; then
  VERIFY_FINISHED=1
  printf '✅ [INIT DOCS PASSED (%s)] 必选契约完整性、双水位线配额、审批留痕与脱敏密钥扫描通过（零磁盘写入）。\n' "$HISTORY_LABEL"
  exit 0
fi

if [ "$AUDIT_ONLY" -eq 1 ]; then
  STAMP_FILE="$ROOT/artifacts/verify/.last_full_pass"
  CUR_STAMP="$(compute_code_stamp)"
  DIRTY_CODE=""
  if [ "$HAS_GIT_REPO" -eq 1 ]; then
    DIRTY_CODE="$(git status --porcelain -- . ':!docs/HANDOFF.md' ':!docs/PLAN.md' 2>/dev/null || true)"
  fi
  if [ -n "$DIRTY_CODE" ]; then
    printf '⚠️  [FULL VERIFY STAMP: DIRTY_WORKTREE] 工作区或暂存区存在尚未 git commit 的代码/测试/门禁改动（与 HEAD 提交不一致）！正式封版终审前必须先提交并确保印章对应 HEAD。\n'
  elif [ -f "$STAMP_FILE" ] && [ "$(cat "$STAMP_FILE" 2>/dev/null || true)" = "$CUR_STAMP" ]; then
    printf '✅ [FULL VERIFY STAMP: VALID] 当前已提交代码树 (HEAD) 已具备对应的全量 verify.sh 通过印章。\n'
  else
    printf '⚠️  [FULL VERIFY STAMP: UNVERIFIED] 当前代码树尚未运行无参全量 verify.sh（或全量通过后代码又有改动）！正式封版前必须补跑全量验收。\n'
  fi
  VERIFY_FINISHED=1
  printf '🔍 [AUDIT PASSED (%s)] 只读门禁、跨提交迁移/测试防篡改与脱敏密钥审计通过（零业务目录写入）。\n' "$HISTORY_LABEL"
  exit 0
fi

# 6. 执行 scripts/project.sh 中定义的项目构建、单测与全量黑盒验收
echo "▶ Running project_quick checks..."
project_quick

if [ "$QUICK_MODE" -eq 1 ]; then
  VERIFY_FINISHED=1
  printf '⚡ [VERIFY QUICK PASSED (%s)] 内循环快速校验通过（未擦除已有验收截图；交棒、合入与封版前必须运行无参全量 bash scripts/verify.sh）。\n' "$HISTORY_LABEL"
  exit 0
fi

echo "▶ Running project_full checks..."
project_full

compute_code_stamp > "$ROOT/artifacts/verify/.last_full_pass"
VERIFY_FINISHED=1
printf '✅ [VERIFY PASSED (%s)] 文档配额、门禁审计、.env 密钥安全与全量构建验收全部通过（已写入全量通过印章，产物位于 artifacts/verify/）。\n' "$HISTORY_LABEL"
