import assert from "node:assert/strict";
import test from "node:test";
import { shellWritePaths, writeKind } from "../src/hooks/tool-policy.js";

const kind = (command: string, windows = false) => writeKind({ hook_event_name: "PreToolUse", session_id: "readonly-test",
  cwd: windows ? "C:\\work\\sample" : "/work/sample", tool_name: "Bash", tool_input: { command, shell: windows ? "pwsh.exe" : "bash" } });

test("统计目录大小和读取归档成员允许直接执行，解压落盘仍检查", () => {
  for (const command of ["du -sh dist public", "du -sh -- dist", "unzip -p trace.zip '*.trace'", "unzip -p trace.zip 'test.trace' | head -20"])
    assert.equal(kind(command), undefined, command);
  for (const command of ["unzip trace.zip", "unzip -p trace.zip -d dist", "unzip -p trace.zip other > trace.txt",
    "unzip -p trace.zip ''*.trace", "du -sh dist && touch stamp"])
    assert.equal(kind(command), "shell", command);
});

test("搜索多个静态文件和列出 Git 引用允许直接读取，仍检查组合命令", () => {
  for (const command of ["sed -n '196,229p' server/index.ts && rg -n 'order|price' server/{index,work-orders}.ts",
    "rg --files src/{api,views} | head -20", "git --git-dir=.data/repo.git for-each-ref '--format=%(refname)' refs/heads/"])
    assert.equal(kind(command), undefined, command);
  for (const command of ["rg order server/{index,work-orders}.ts && touch stamp", "rg order src/{api,$dir}",
    "rg order src/{api,-f}", "rg --pre=node order src/{api,views}", "{ rg order src; }",
    "unzip -p trace.zip src/{api,views}", "git for-each-ref --format=%s --output=refs.txt"])
    assert.equal(kind(command), "shell", command);
});

test("只读搜索的引号内正则与字符不是 shell 控制操作", async t => {
  for (const command of [
    'rg -n "loadDetails|invoke" src', "rg -n 'loadDetails|invoke' src",
    'rg -n "^value$" src', "rg -n 'a;b>c' src", 'rg -- "--pre=pattern" src',
    'rg -n "load\\(value\\)" src', 'grep -nE "load|invoke" src/index.js',
    'rg -n "a&b<c>d" src', "rg -n '\\$literal|other' src", 'rg load src # > not-a-file',
  ]) await t.test(command, () => assert.equal(kind(command), undefined));
});

test("Windows 原生读取、exe 名称和调用运算符可确定为只读", async t => {
  for (const command of [
    'rg.exe -n "loadDetails|invoke" src', 'Get-Content -LiteralPath "src\\main.js"',
    'Get-ChildItem -Path src -Recurse', 'Select-String -Path "src\\main.js" -Pattern "load|invoke"',
    'Get-Content src/main.js | Select-Object -First 20',
    '& "C:\\Program Files\\ripgrep\\rg.exe" -n "load|invoke" src',
    'Get-Content -LiteralPath \'src\\it\'\'s.js\'',
    'powershell.exe -NoProfile -Command "Get-Content src/main.js | Select-Object -First 3"',
    'pwsh -NonInteractive -Command \'Select-String -Path src/main.js -Pattern "load|invoke"\'',
    'pwsh -NoProfile -Command Get-Location',
  ]) await t.test(command, () => assert.equal(kind(command, true), undefined));
});

test("只读命令链、宿主 shell 包装和 Git 工作目录参数不会进入修改检查", async t => {
  for (const command of [
    "git status --short --branch && git log -8 --date=iso --pretty=format:'%h %ad %an %s' && printf '\\n--- branches ---\\n' && git branch -vv && printf '\\n--- recent files ---\\n' && rg --files src/pages src/components | head -80",
    "git branch --all --verbose", "git branch -avv",
    'pwd; rg -n "load|invoke" src', 'rg -n "load|invoke" src | head -n 20',
    'cd src && cat index.js', 'git -C /work/sample status --short',
    'git --no-pager diff -- src/index.js', 'git branch --list "feature/*"',
    '/bin/zsh -lc \'rg -n "load|invoke" src\'',
    '/bin/zsh -lc pwd',
    'bash -c "cat src/index.js | head -n 5"',
    'sed -n \'1,20p\' src/index.js | head -n 3',
    'nl -ba src/index.js', 'cat src/index.js | sed -n \'1,20p\'',
    'nl -ba src/index.js | sed -n \'1,20p\'', 'git status --short && nl -ba src/index.js',
    'rg --files src/{hooks,context}', 'sed -n \'4,9p;12,19p\' src/main.ts',
    'bash -lc \'nl -ba src/index.js | head -n 20\'',
  ]) await t.test(command, () => assert.equal(kind(command), undefined));
});

test("管道中含写入、重定向和执行扩展时仍进入修改检查", async t => {
  for (const command of [
    'rg "load|invoke" src > result.txt', 'rg load src | tee result.txt',
    'rg --files src/{hooks,context} > out.txt', 'rg --files src/{hooks,$dir}',
    "sed -n '1,4p;w out.txt' src/main.ts",
    'cat src/index.js; rm src/index.js', 'cat src/index.js && node -e "write()"',
    'rg --pre=node load src', 'rg --pre node load src',
    'rg --hostname-bin=/tmp/script load src', 'sed -i "s/a/b/" src/index.js',
    'git diff --output=result.txt', 'git branch -D other',
    'git branch -vv new-feature', 'git branch --list --set-upstream-to=origin/main', 'git branch -v -m renamed',
    'file -C -m custom.magic',
    'sh -c \'cat src/index.js; touch result.txt\'',
    'nl -ba src/index.js > result.txt', 'nl -ba src/index.js | tee result.txt',
    'nl -ba src/index.js; touch result.txt', 'nl -ba "$(touch result.txt)"',
    'cat src/index.js | sed -n \'1,20w result.txt\'',
    'cat src/index.js | sed -n \'1,20p; e touch result.txt\'',
    'cat src/index.js | sed -n \'1,20p\' --file script.sed',
  ]) await t.test(command, () => assert.equal(kind(command), "shell"));
  for (const command of [
    'Get-Content src/main.js | Set-Content other.js', 'Get-Content src/main.js > other.js',
    'powershell.exe -NoProfile -Command "Get-Content src/main.js; Remove-Item src/main.js"',
    'pwsh -EncodedCommand ZQBjAGgAbwAgAHgA',
  ]) await t.test(command, () => assert.equal(kind(command, true), "shell"));
});

test("动态替换、脚本块、未闭合引号和超限输入不直接放行", async t => {
  for (const command of [
    'cat "$(node -e evil)"', 'cat `node -e evil`', 'rg "$PATTERN" src',
    'rg "unclosed src', 'python -c "print(1)"', 'node -e "console.log(1)"',
    'cat x | xargs rm', 'cat '+ 'x'.repeat(70000),
  ]) await t.test(command.slice(0, 90), () => assert.equal(kind(command), "shell"));
  for (const command of [
    'Get-Content "$(Remove-Item x)"', 'Get-Content $path',
    'Get-Content @parameters',
    'Get-Content x | ForEach-Object { Set-Content other $_ }',
  ]) await t.test(command, () => assert.equal(kind(command, true), "shell"));
});

test("插件管理仍可执行且不把配置字面值误认为管道", () => {
  assert.equal(kind('codex -c \'marketplaces.project-dev-team.sparse_paths=[".agents/plugins","plugins/project-dev-agent"]\' plugin list --marketplace project-dev-team --json'), undefined);
  assert.equal(kind('git switch --detach published'), undefined);
  const root = 'C:\\Users\\Person\\.codex\\plugins\\agent\\0.13.5';
  assert.equal(writeKind({ hook_event_name: "PreToolUse", cwd: 'C:\\work', session_id: "windows-cli", tool_name: "Bash",
    tool_input: { command: 'node.exe "c:\\users\\person\\.CODEX\\plugins\\AGENT\\0.13.5\\runtime\\cli.mjs" runtime status' } }, root), undefined);
});

test("shell 写入只在目标可静态确认时进入文件范围核对", () => {
  const input = (command: string) => ({ hook_event_name: "PreToolUse" as const, cwd: "/work/sample", session_id: "shell-target", tool_name: "Bash", tool_input: { command } });
  assert.deepEqual(shellWritePaths(input("sed -i 's/a/b/' src/index.js")), ["src/index.js"]);
  assert.deepEqual(shellWritePaths(input("cp src/a.js src/b.js")), ["src/b.js"]);
  assert.deepEqual(shellWritePaths(input("mv src/a.js src/b.js")), ["src/a.js", "src/b.js"]);
  assert.deepEqual(shellWritePaths(input("tee src/a.js src/b.js")), ["src/a.js", "src/b.js"]);
  assert.equal(shellWritePaths(input("mv a.js b.js src")), undefined);
  assert.deepEqual(shellWritePaths(input("rm -f src/a.js")), ["src/a.js"]);
  for (const command of ["git reset --hard HEAD", "git clean -fd", "git checkout -- .", "git restore -- src/index.js",
    "git apply change.patch", "git merge feature", "git rebase main", "git cherry-pick abc123", "git revert abc123", "git stash pop"])
    assert.equal(shellWritePaths(input(command)), undefined, command);
  assert.equal(shellWritePaths(input("git add src/index.js")), null);
  assert.deepEqual(shellWritePaths(input("git status --short; rm -f src/a.js")), ["src/a.js"]);
  assert.equal(shellWritePaths(input("node -e 'writeFile()'")), undefined);
});

test("本机监听探测和明确禁用外部配置的健康查询只读，写入和动态选项仍受保护", () => {
  for (const command of ["lsof -nP -iTCP:4177 -sTCP:LISTEN", "lsof -t -i:5177", "curl -q -fsS http://127.0.0.1:5177/health"])
    assert.equal(kind(command), undefined, command);
  for (const command of ["lsof -nP -iTCP:70000", "lsof -iTCP:5177 -Dutmp", "lsof -t -i:5177 | xargs kill",
    "lsof -iTCP:4177 > log", "lsof -iTCP:$PORT", "./lsof -iTCP:5177", "curl -fsS http://localhost:5177/health",
    "curl -q -o out http://localhost:5177/health", "curl -q -d data http://localhost:5177/health",
    "curl -q http://localhost:5177/reset", "curl -q http://example.com:5177/health"])
    assert.equal(kind(command), "shell", command);
});

test("Git 文件树与标签只对白名单中的本地静态展示语法豁免", () => {
  for (const command of ["git ls-tree -r --name-only HEAD -- tests/", "git ls-tree -r --name-only v0.16.7 tests", "git ls-tree -r --name-only HEAD -- 'src/药品 列表.ts'",
    "git ls-tree -r --name-only refs/heads/main -- src/app.ts | head -20", "git tag --list", "git tag --list v0.16.7"])
    assert.equal(kind(command), undefined, command);
  assert.equal(kind('git.exe ls-tree -r --name-only HEAD -- "src\\药品 列表.ts"', true), undefined);
  for (const command of ["git tag --list | ./tools/head -n 5", "git tag --list | git -C ../other status",
    "git tag --list | bash -c 'cat src/main'", "git ls-tree -r --name-only HEAD -- tests//",
    "git ls-tree -r --name-only HEAD -- /", "git tag --list v0.16.7 --delete", "git tag --list -f", "git tag --list '*'", "git tag --list --format=x",
    "git tag --list v0.16.7 --contains HEAD", "git --git-dir=other tag --list", "git --work-tree ../other ls-tree -r --name-only HEAD src",
    "git ls-tree -r --name-only HEAD -- --output", "git ls-tree -r --name-only --help src", "git ls-tree -r --name-only HEAD src/../out",
    "git ls-tree -r --name-only HEAD src/*", "git ls-tree -r --name-only HEAD -- 'src/*'", "git ls-tree -r --name-only HEAD 'src/$file'",
    "git ls-tree -r --name-only HEAD -- src other", "git ls-tree -r --name-only HEAD -- src | cat > out", "git tag --list | tee other",
    "git tag --list | xargs touch", "git tag --list | git checkout -- src", "git tag --list || rm other", "git tag --list; touch other",
    "git tag --list && git switch other", "git tag --list $(touch other)", "git tag --list `touch other`", "cd ../other && git tag --list",
    "git -C ../other ls-tree -r --name-only HEAD src", "./git tag --list", "/other/git tag --list", "git ls-tree -r --name-only HEAD '--' '../other'"])
    assert.equal(kind(command), "shell", command);
  for (const command of ["git tag --list | Set-Content other", "git ls-tree -r --name-only HEAD ..\\other",
    "git.exe ls-tree -r --name-only HEAD $path", "git ls-tree -r --name-only HEAD C:\\other"])
    assert.equal(kind(command, true), "shell", command);
  const input = { hook_event_name: "PreToolUse" as const, cwd: "/work", session_id: "git-test", tool_name: "exec_command" };
  assert.equal(writeKind({ ...input, tool_input: { cmd: "git tag --list", shell: "custom-shell" } }), "shell");
  assert.equal(writeKind({ ...input, tool_input: { cmd: "git tag bad", command: "git tag --list" } }), "shell");
  assert.equal(shellWritePaths({ ...input, tool_input: { cmd: "git tag --list > git" } }), undefined);
  assert.equal(shellWritePaths({ ...input, tool_input: { cmd: "git tag --list --delete other && touch src/auth.js" } }), undefined);
});
