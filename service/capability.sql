-- 已有表补列
ALTER TABLE desk_files ADD COLUMN IF NOT EXISTS created_at timestamptz;
UPDATE desk_files SET created_at = now() WHERE created_at IS NULL;   -- 旧文件从升级时起算 7 天观察期
ALTER TABLE desk_files ALTER COLUMN created_at SET DEFAULT now();
ALTER TABLE desk_files ADD COLUMN IF NOT EXISTS upload_id text;
ALTER TABLE desk_files ADD COLUMN IF NOT EXISTS upload_cleanup_at timestamptz;
CREATE INDEX IF NOT EXISTS desk_files_upload_cleanup ON desk_files(team_id,upload_cleanup_at,id)
  WHERE upload_cleanup_at IS NOT NULL;
CREATE TABLE IF NOT EXISTS desk_package_downloads (
  id text PRIMARY KEY, team_id text NOT NULL REFERENCES teams(id), owner_id text NOT NULL,
  making_id text NOT NULL, mode text NOT NULL, object_key text UNIQUE NOT NULL,
  name text NOT NULL, expires_at timestamptz NOT NULL, ready boolean NOT NULL DEFAULT false
);
CREATE INDEX IF NOT EXISTS desk_package_downloads_cleanup ON desk_package_downloads(team_id,expires_at,id);
CREATE INDEX IF NOT EXISTS desk_files_orphan_candidates ON desk_files(team_id,created_at,id)
  WHERE state IN ('ready','deleting');
-- 旧素材的首次发布时间：用已有的 materials 活动回填（R28）
UPDATE desk_records r SET first_published_at = a.t
FROM (SELECT team_id, source_id, min(happened_at) t FROM desk_activity WHERE metric='materials' GROUP BY team_id, source_id) a
WHERE r.kind='material' AND r.first_published_at IS NULL AND a.team_id=r.team_id AND a.source_id=r.id;
ALTER TABLE desk_material_feedback ADD COLUMN IF NOT EXISTS restricted boolean NOT NULL DEFAULT false;
ALTER TABLE desk_artifact_comments ADD COLUMN IF NOT EXISTS restricted boolean NOT NULL DEFAULT false;
ALTER TABLE desk_hot_idea_notes ADD COLUMN IF NOT EXISTS first_public_at timestamptz;
UPDATE desk_hot_idea_notes SET first_public_at = modified_at WHERE visibility='public' AND first_public_at IS NULL;

-- 来源执行记录，旧快照没有执行方。
ALTER TABLE desk_hot_boards ADD COLUMN IF NOT EXISTS acquisition jsonb;
ALTER TABLE desk_hot_archive ADD COLUMN IF NOT EXISTS acquisition jsonb;

-- 团队设置与次数上限
CREATE TABLE IF NOT EXISTS desk_team_settings (
  team_id text NOT NULL REFERENCES teams(id), key text NOT NULL, value jsonb NOT NULL,
  version integer NOT NULL DEFAULT 1, updated_by text NOT NULL, updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(team_id,key));
CREATE TABLE IF NOT EXISTS desk_usage (
  team_id text NOT NULL, subject text NOT NULL, kind text NOT NULL, period text NOT NULL,
  count integer NOT NULL CHECK (count >= 0), PRIMARY KEY(team_id,subject,kind,period));

-- 长操作（§0.1）
CREATE TABLE IF NOT EXISTS desk_operations (
  team_id text NOT NULL, id text NOT NULL, owner_id text NOT NULL, kind text NOT NULL,
  request_key text NOT NULL, subject_kind text NOT NULL DEFAULT '', subject_id text NOT NULL DEFAULT '',
  status text NOT NULL CHECK (status IN ('running','done','failed','cancelled')),
  lease_until timestamptz NOT NULL, deadline timestamptz NOT NULL, result jsonb, problem text NOT NULL DEFAULT '',
  run_ids jsonb NOT NULL DEFAULT '[]', created_at timestamptz NOT NULL DEFAULT now(), finished_at timestamptz,
  trimmed_at timestamptz, PRIMARY KEY(team_id,id), UNIQUE(team_id,owner_id,request_key));
ALTER TABLE desk_operations ADD COLUMN IF NOT EXISTS holder text;
ALTER TABLE desk_operations ADD COLUMN IF NOT EXISTS request_hash text;
ALTER TABLE desk_operations ADD COLUMN IF NOT EXISTS registration jsonb NOT NULL DEFAULT '{}'::jsonb;

-- 任务卡版本与运行记录（E2、E6、整改 D12）
CREATE TABLE IF NOT EXISTS desk_task_card_versions (
  team_id text NOT NULL, card_id text NOT NULL, version integer NOT NULL,
  instructions text NOT NULL, prohibitions text NOT NULL,
  source text NOT NULL CHECK (source IN ('code','admin','proposal')),
  proposal_id text, reason text NOT NULL DEFAULT '', created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(team_id,card_id,version));
CREATE TABLE IF NOT EXISTS desk_task_card_active (
  team_id text NOT NULL, card_id text NOT NULL, version integer NOT NULL, revision integer NOT NULL DEFAULT 1,
  updated_by text NOT NULL, updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(team_id,card_id), FOREIGN KEY(team_id,card_id,version) REFERENCES desk_task_card_versions(team_id,card_id,version));
CREATE TABLE IF NOT EXISTS desk_task_card_activations (   -- 每次切换生效版本的流水，供回退核对
  team_id text NOT NULL, card_id text NOT NULL, revision integer NOT NULL, from_version integer, to_version integer NOT NULL,
  actor_id text NOT NULL, proposal_id text, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(team_id,card_id,revision));
CREATE TABLE IF NOT EXISTS desk_ai_runs (
  team_id text NOT NULL, id text NOT NULL, card_id text NOT NULL, card_version integer NOT NULL,
  code_revision integer NOT NULL, stage text NOT NULL DEFAULT '', params jsonb NOT NULL,   -- {tier,maxTokens,timeoutMs,outputSpecHash}
  actor_id text NOT NULL, call_id text, model_label text NOT NULL DEFAULT '',
  subject_kind text NOT NULL DEFAULT '', subject_id text NOT NULL DEFAULT '', operation_id text,
  evidence jsonb NOT NULL DEFAULT '[]',          -- 只存定位：[{id:'E1',label,source:{kind,id,version,field},chars}]
  input jsonb, output jsonb,                      -- 限期，90 天后置 NULL
  status text NOT NULL CHECK (status IN ('ok','invalid','failed','cancelled')),
  error_code text, retried boolean NOT NULL DEFAULT false, truncated boolean NOT NULL DEFAULT false,
  duration_ms integer NOT NULL DEFAULT 0, created_at timestamptz NOT NULL DEFAULT now(), trimmed_at timestamptz,
  PRIMARY KEY(team_id,id));
CREATE INDEX IF NOT EXISTS desk_ai_runs_card ON desk_ai_runs(team_id,card_id,card_version,created_at);
CREATE INDEX IF NOT EXISTS desk_ai_runs_subject ON desk_ai_runs(team_id,subject_kind,subject_id);
ALTER TABLE desk_model_calls ADD COLUMN IF NOT EXISTS model_label text;   -- 节点回写时记下本次调用实际使用的模型

-- 热点分析（B3、T1）
CREATE TABLE IF NOT EXISTS desk_hot_analyses (
  team_id text NOT NULL, id text NOT NULL, owner_id text NOT NULL, source_key text NOT NULL,
  idea_id text, run_id text NOT NULL, result jsonb NOT NULL, basis text NOT NULL, read_by text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(team_id,id));
CREATE INDEX IF NOT EXISTS desk_hot_analyses_source ON desk_hot_analyses(team_id,owner_id,source_key,created_at DESC);

-- 素材标记（F4、G3）：由他人的评价触发，与作者的素材版本分开存放
CREATE TABLE IF NOT EXISTS desk_material_flags (
  team_id text NOT NULL, id text NOT NULL, material_id text NOT NULL, flag text NOT NULL CHECK (flag IN ('stale','broken')),
  material_version integer NOT NULL, raised_by_kind text NOT NULL CHECK (raised_by_kind IN ('evaluation','proposal')),
  raised_at timestamptz NOT NULL DEFAULT now(), cleared_at timestamptz,
  clear_reason text CHECK (clear_reason IN ('new-version','author-confirmed','proposal-reverted')),
  PRIMARY KEY(team_id,id));
CREATE UNIQUE INDEX IF NOT EXISTS desk_material_flags_open ON desk_material_flags(team_id,material_id,flag) WHERE cleared_at IS NULL;

-- AI 素材候选的事实（I3 采纳率；草稿删除后仍保留）
CREATE TABLE IF NOT EXISTS desk_candidate_facts (
  team_id text NOT NULL, draft_id text NOT NULL, run_id text NOT NULL, card_version integer NOT NULL,
  idea_id text, kind text NOT NULL, owner_id text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz, PRIMARY KEY(team_id,draft_id));

-- 一键创作（T1–T8、D1–D4）
ALTER TABLE desk_makings ADD COLUMN IF NOT EXISTS entry text NOT NULL DEFAULT 'ai';
-- 旧的制作（测试数据）一律视为已结束，不出现在「我进行中的创作」中；新代码插入时总是显式写 stage
ALTER TABLE desk_makings ADD COLUMN IF NOT EXISTS stage text NOT NULL DEFAULT 'done';
ALTER TABLE desk_makings ADD COLUMN IF NOT EXISTS need jsonb;
ALTER TABLE desk_makings ADD COLUMN IF NOT EXISTS draft_id text;
ALTER TABLE desk_makings ADD COLUMN IF NOT EXISTS idea jsonb;
ALTER TABLE desk_makings ADD COLUMN IF NOT EXISTS package_reason jsonb;
ALTER TABLE desk_makings ADD COLUMN IF NOT EXISTS plan_confirmed_version integer;   -- 确认方案时的制作版本；方案再被修改即作废
ALTER TABLE desk_makings ADD COLUMN IF NOT EXISTS run_ids jsonb NOT NULL DEFAULT '{}';  -- {T3:[…],T4:[…],T5:[…]…}
ALTER TABLE desk_makings ADD COLUMN IF NOT EXISTS link_prompt text NOT NULL DEFAULT 'none';  -- none|pending|shown
ALTER TABLE desk_makings ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE desk_makings ADD COLUMN IF NOT EXISTS plan_version integer NOT NULL DEFAULT 0;   -- 方案每改一次加 1；确认与生成都按它核对
ALTER TABLE desk_makings ADD COLUMN IF NOT EXISTS package_received_at timestamptz;          -- 客户端确认完整收到接管包的时间
CREATE TABLE IF NOT EXISTS desk_recommendations (          -- 只追加：每次推荐一行
  team_id text NOT NULL, id text NOT NULL, artifact_id text NOT NULL, format text NOT NULL, run_id text, card_version integer,
  candidates jsonb NOT NULL, items jsonb NOT NULL, try_new jsonb NOT NULL DEFAULT '[]',
  chosen jsonb, chosen_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(team_id,id));
CREATE INDEX IF NOT EXISTS desk_recommendations_artifact ON desk_recommendations(team_id,artifact_id,created_at DESC);

-- 帖子与读数（A2–A10、N2–N4、N8）
CREATE TABLE IF NOT EXISTS desk_posts (
  team_id text NOT NULL, id text NOT NULL, artifact_id text NOT NULL, artifact_version integer NOT NULL,
  owner_id text NOT NULL, platform text NOT NULL, platform_name text NOT NULL, url text NOT NULL,
  published_on date NOT NULL, origin text NOT NULL CHECK (origin IN ('manual','legacy-link')),
  version integer NOT NULL DEFAULT 1, created_at timestamptz NOT NULL DEFAULT now(),
  removed_at timestamptz, PRIMARY KEY(team_id,id));
ALTER TABLE desk_posts ADD COLUMN IF NOT EXISTS content_bound boolean NOT NULL DEFAULT true;  -- 回传前登记的帖子为 false，首次有效回传时绑定交付版本
-- 只对仍有效的新登记查重；旧登记中的重复链接原样保留
CREATE UNIQUE INDEX IF NOT EXISTS desk_posts_manual_url ON desk_posts(team_id,artifact_id,url) WHERE removed_at IS NULL AND origin='manual';
CREATE INDEX IF NOT EXISTS desk_posts_day ON desk_posts(team_id,published_on) WHERE removed_at IS NULL;
CREATE TABLE IF NOT EXISTS desk_post_readings (
  team_id text NOT NULL, post_id text NOT NULL, batch_id text NOT NULL, metric text NOT NULL,
  value bigint NOT NULL CHECK (value >= 0), approximate boolean NOT NULL DEFAULT false,
  observed_at timestamptz NOT NULL, recorded_by text NOT NULL,
  PRIMARY KEY(team_id,post_id,batch_id,metric), FOREIGN KEY(team_id,post_id) REFERENCES desk_posts(team_id,id));
ALTER TABLE desk_post_readings ADD COLUMN IF NOT EXISTS archived_at timestamptz;
ALTER TABLE desk_post_readings ADD COLUMN IF NOT EXISTS archived_url text;
CREATE INDEX IF NOT EXISTS desk_post_readings_time ON desk_post_readings(team_id,post_id,metric,observed_at DESC);
-- 旧的手工链接升级为帖子：用旧链接自己的 id 保证幂等；平台为空或缺链接的跳过（§8.1）
INSERT INTO desk_posts(team_id,id,artifact_id,artifact_version,owner_id,platform,platform_name,url,published_on,origin)
SELECT r.team_id, l->>'id', r.id, r.version, r.author_id, 'other', btrim(l->>'platform'), l->>'url',
       (coalesce(r.modified_at,r.created_at) AT TIME ZONE t.timezone)::date, 'legacy-link'
FROM desk_records r JOIN teams t ON t.id=r.team_id
CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(r.data#>'{handoff,publishedLinks}')='array'
  THEN r.data#>'{handoff,publishedLinks}' ELSE '[]'::jsonb END) l
WHERE r.kind='artifact' AND coalesce(l->>'id','')<>'' AND coalesce(l->>'url','')<>'' AND coalesce(btrim(l->>'platform'),'')<>''
ON CONFLICT (team_id,id) DO NOTHING;

-- 评价卡与成品点赞（F1–F8、F7a）
CREATE TABLE IF NOT EXISTS desk_evaluations (
  team_id text NOT NULL, id text NOT NULL, artifact_id text NOT NULL, author_id text NOT NULL,
  version integer NOT NULL DEFAULT 1, recommendation text CHECK (recommendation IN ('fit','partial','unfit')),
  body text NOT NULL DEFAULT '', restricted boolean NOT NULL DEFAULT false,
  target_material_ids text[] NOT NULL DEFAULT '{}',          -- 受限文字写给哪几条素材（F7a）
  scores_updated_at timestamptz NOT NULL DEFAULT now(), text_updated_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(team_id,id), UNIQUE(team_id,artifact_id,author_id));
CREATE TABLE IF NOT EXISTS desk_evaluation_items (
  team_id text NOT NULL, evaluation_id text NOT NULL, material_id text NOT NULL, material_version integer NOT NULL,
  rating text NOT NULL CHECK (rating IN ('up','mid','down')), reasons text[] NOT NULL DEFAULT '{}',
  PRIMARY KEY(team_id,evaluation_id,material_id), FOREIGN KEY(team_id,evaluation_id) REFERENCES desk_evaluations(team_id,id));
ALTER TABLE desk_evaluation_items ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();  -- 每一项评分自己的时间
ALTER TABLE desk_evaluation_items ADD COLUMN IF NOT EXISTS rated_current boolean NOT NULL DEFAULT true;  -- 保存时评分是否用于当前素材版本
CREATE TABLE IF NOT EXISTS desk_evaluation_history (   -- 每次修改前的版本；changed 写明改了分数还是文字
  team_id text NOT NULL, evaluation_id text NOT NULL, version integer NOT NULL, snapshot jsonb NOT NULL,
  changed text[] NOT NULL, replaced_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(team_id,evaluation_id,version));
ALTER TABLE desk_evaluations ADD COLUMN IF NOT EXISTS first_text_at timestamptz;
UPDATE desk_evaluations e SET first_text_at=coalesce(
  (SELECT min((h.snapshot->>'textUpdatedAt')::timestamptz) FROM desk_evaluation_history h
   WHERE h.team_id=e.team_id AND h.evaluation_id=e.id AND (h.snapshot->>'body')~'[^[:space:]]'),
  CASE WHEN e.body~'[^[:space:]]' THEN e.text_updated_at END)
WHERE e.first_text_at IS NULL;
CREATE TABLE IF NOT EXISTS desk_artifact_likes (
  team_id text NOT NULL, artifact_id text NOT NULL, user_id text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(team_id,artifact_id,user_id));

-- 榜单人工调整（G5，经提案批准）
CREATE TABLE IF NOT EXISTS desk_ranking_adjustments (
  team_id text NOT NULL, id text NOT NULL, material_id text NOT NULL,
  op text NOT NULL CHECK (op IN ('promote','demote','trial')), proposal_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), revoked_at timestamptz, PRIMARY KEY(team_id,id));

-- 方向搜索的展示事实（I3 留存率；结果表被覆盖后仍保留）
CREATE TABLE IF NOT EXISTS desk_direction_exposures (
  team_id text NOT NULL, search_id text NOT NULL, owner_id text NOT NULL, topic_id text NOT NULL,
  source_key text NOT NULL, provider text NOT NULL, relevance text, screen_run_id text,
  shown boolean NOT NULL DEFAULT true,          -- 被筛为 low、没有展示给成员的结果也记一行，shown=false
  shown_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(team_id,search_id,topic_id,source_key));

-- 复盘、观点、议题、提案（G1–G5、H1–H8、T10–T12、T16）
CREATE TABLE IF NOT EXISTS desk_reviews (
  team_id text NOT NULL, id text NOT NULL, level text NOT NULL CHECK (level IN ('day','week','month','year')),
  period_key text NOT NULL, seq integer NOT NULL DEFAULT 1,
  status text NOT NULL CHECK (status IN ('running','done','failed','empty')),
  generated_by text NOT NULL, admin_run boolean NOT NULL DEFAULT false,   -- 管理员触发的复盘才处理全部受限文字
  lease_until timestamptz, attempt integer NOT NULL DEFAULT 1,
  run_ids jsonb NOT NULL DEFAULT '[]', watermark_from timestamptz NOT NULL, watermark_to timestamptz NOT NULL,
  stats jsonb NOT NULL DEFAULT '{}', summary text NOT NULL DEFAULT '', digest text NOT NULL DEFAULT '',
  problem text NOT NULL DEFAULT '', created_at timestamptz NOT NULL DEFAULT now(), finished_at timestamptz,
  PRIMARY KEY(team_id,id), UNIQUE(team_id,level,period_key,seq));
ALTER TABLE desk_reviews ADD COLUMN IF NOT EXISTS holder text;            -- 执行凭证：reviewId + attempt 的随机值
ALTER TABLE desk_reviews ADD COLUMN IF NOT EXISTS input_fingerprint text; -- 完成时这一期统计输入的指纹，用于判断「有新数据」
ALTER TABLE desk_reviews ADD COLUMN IF NOT EXISTS model_started boolean NOT NULL DEFAULT false;
ALTER TABLE desk_reviews ADD COLUMN IF NOT EXISTS quota_refunded boolean NOT NULL DEFAULT false;
ALTER TABLE desk_reviews ADD COLUMN IF NOT EXISTS quota_day text;
UPDATE desk_reviews SET quota_day=period_key WHERE level='day' AND status<>'empty' AND quota_day IS NULL;
ALTER TABLE desk_reviews ADD COLUMN IF NOT EXISTS evidence_sources jsonb NOT NULL DEFAULT '[]'::jsonb;
CREATE TABLE IF NOT EXISTS desk_review_points (
  team_id text NOT NULL, id text NOT NULL, review_id text NOT NULL,
  source_kind text NOT NULL CHECK (source_kind IN ('evaluation','feedback','comment')), source_id text NOT NULL, source_version integer NOT NULL,
  author_id text NOT NULL, restricted boolean NOT NULL DEFAULT false, visible_to text[] NOT NULL DEFAULT '{}',  -- 受限时可见的成员（管理员另行放行）
  target_kind text NOT NULL CHECK (target_kind IN ('material','recommendation','direction','personal-direction','ranking','workflow')),
  target_id text NOT NULL DEFAULT '', point_type text NOT NULL CHECK (point_type IN ('strength','problem','suggestion','missing')),
  quote text NOT NULL, specific boolean NOT NULL, issue_id text, PRIMARY KEY(team_id,id));
CREATE TABLE IF NOT EXISTS desk_text_processing (   -- 每条文字的每个版本只拆解一次；受限文字等待有权限的复盘
  team_id text NOT NULL, source_kind text NOT NULL, source_id text NOT NULL, source_version integer NOT NULL,
  review_id text NOT NULL, processed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(team_id,source_kind,source_id,source_version));
CREATE TABLE IF NOT EXISTS desk_issues (
  team_id text NOT NULL, id text NOT NULL, review_id text NOT NULL, title text NOT NULL,
  action text NOT NULL, to_user text NOT NULL, target_kind text NOT NULL, target_id text NOT NULL DEFAULT '',
  people integer NOT NULL, specific boolean NOT NULL, urgent boolean NOT NULL DEFAULT false,
  restricted boolean NOT NULL DEFAULT false, visible_to text[] NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','adopted','rejected','verified')),
  reason text NOT NULL DEFAULT '', decided_by text, decided_at timestamptz, adopted_at timestamptz, verified_at timestamptz,
  version integer NOT NULL DEFAULT 1, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(team_id,id));
CREATE TABLE IF NOT EXISTS desk_proposals (
  team_id text NOT NULL, id text NOT NULL, review_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('ranking','direction','recommend','task-card','dev-suggestion','keep','retain','revert')),
  target jsonb NOT NULL, problem text NOT NULL, quotes jsonb NOT NULL DEFAULT '[]', before_after jsonb NOT NULL DEFAULT '{}',
  expected text NOT NULL DEFAULT '', check_metric text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','candidate-ready','applied','rejected','reverted','recorded','failed')),
  decided_by text, decided_at timestamptz, applied_at timestamptz, reason text NOT NULL DEFAULT '',
  applied jsonb, version integer NOT NULL DEFAULT 1, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(team_id,id));

ALTER TABLE desk_proposals ADD COLUMN IF NOT EXISTS evidence_people integer;
ALTER TABLE desk_proposals ADD COLUMN IF NOT EXISTS evidence_mentions integer;

-- 需求池（O1）
CREATE TABLE IF NOT EXISTS desk_demands (
  team_id text NOT NULL, id text NOT NULL, author_id text NOT NULL, body text NOT NULL, norm_key text NOT NULL,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','direction','met')),
  direction_id text, material_id text, origin text NOT NULL DEFAULT 'member' CHECK (origin IN ('member','review')),
  review_mentions integer NOT NULL DEFAULT 0,          -- 复盘合并的次数；不计入 +1 人数，也不显示为人名
  version integer NOT NULL DEFAULT 1, created_at timestamptz NOT NULL DEFAULT now(), met_at timestamptz, PRIMARY KEY(team_id,id));
CREATE UNIQUE INDEX IF NOT EXISTS desk_demands_open_key ON desk_demands(team_id,norm_key) WHERE status='open';
CREATE TABLE IF NOT EXISTS desk_demand_votes (
  team_id text NOT NULL, demand_id text NOT NULL, user_id text NOT NULL, note text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(team_id,demand_id,user_id));

-- 每天首次打开时触发的任务（L2、M1、M4）
CREATE TABLE IF NOT EXISTS desk_daily_jobs (
  scope text NOT NULL,              -- 团队 id；全局的榜单任务用 '*'
  job text NOT NULL, day date NOT NULL,
  status text NOT NULL CHECK (status IN ('running','done','failed')),
  holder text NOT NULL, lease_until timestamptz NOT NULL, attempt integer NOT NULL DEFAULT 1,
  started_at timestamptz NOT NULL DEFAULT now(), finished_at timestamptz, detail jsonb NOT NULL DEFAULT '{}',
  PRIMARY KEY(scope,job,day));
-- L4a：旧库中已存在的每日快照仅作兼容保留，无读写入口。

-- L13：工作台自管成员。Work 只确认身份，成员加入由工作台管理员批准。
CREATE TABLE IF NOT EXISTS desk_join_requests (
  team_id text NOT NULL REFERENCES teams(id), user_id text NOT NULL,
  display_name text, avatar_url text,
  status text NOT NULL CHECK (status IN ('pending','rejected')),
  requested_at timestamptz NOT NULL DEFAULT now(), decided_at timestamptz, decided_by text,
  PRIMARY KEY(team_id,user_id));
