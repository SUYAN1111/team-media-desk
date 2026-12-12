INSERT INTO teams(id,name) VALUES('legacy','冻结样本');
INSERT INTO team_members(team_id,user_id,role) VALUES('legacy','owner','admin');
INSERT INTO desk_files(id,team_id,owner_id,name,mime,size,object_key,state)
VALUES('history-file','legacy','owner','history.txt','text/plain',7,'legacy-object','ready');

INSERT INTO desk_records(team_id,id,kind,author_id,title,body,subtype,data,created_at,modified_at,archived_at)
VALUES
 ('legacy','old-material','material','owner','旧素材','保留旧字段','experience',
  '{"summary":"旧用途"}','2025-12-31T16:00:00Z',NULL,NULL),
 ('legacy','old-artifact','artifact','owner','旧成品','回传原文','article',
  '{"handoff":{"publishedLinks":[{"id":"link-one","platform":"X","url":"https://example.test/post"},{"id":"link-two","platform":"X","url":"https://example.test/post"},{"id":"empty-platform","platform":" ","url":"https://example.test/empty"}]}}',
  '2025-12-31T16:00:00Z','2026-01-01T18:00:00Z',NULL),
 ('legacy','archived-idea','idea','owner','已归档灵感','保留归档','note','{}',
  '2025-12-31T16:00:00Z',NULL,'2026-02-01T00:00:00Z');

INSERT INTO desk_versions(team_id,id,version,snapshot) VALUES
 ('legacy','old-material',1,'{"title":"旧素材","data":{"attachments":[{"id":"history-file"}]}}'),
 ('legacy','old-artifact',1,'{"title":"旧成品","data":{}}');
INSERT INTO desk_activity(team_id,metric,source_id,owner_id,actor_id,origin,happened_at)
VALUES
 ('legacy','materials','old-material','owner','owner','original','2026-01-01T00:00:00Z'),
 ('legacy','ideas','archived-idea','owner','owner','original','2025-12-31T16:00:00Z'),
 ('legacy','artifacts','old-artifact','owner','owner','original','2025-12-31T16:00:00Z');

INSERT INTO desk_makings(team_id,id,author_id,brief,plan)
VALUES('legacy','old-artifact','owner','旧需求','{"main":"旧大纲","extra":"旧补充","entries":[]}');

INSERT INTO desk_connections(id,team_id,owner_id,platform,label,target_id,secret)
VALUES('old-bot','legacy','owner','telegram','演示','old-target','frozen-test-only');
INSERT INTO desk_deliveries(id,team_id,owner_id,artifact_id,artifact_version,connection_id,body,request_id,
  scheduled_at,status,actual_at,confirmed_at,receipt)
VALUES('old-delivery','legacy','owner','old-artifact',1,'old-bot','旧投递正文','legacy-request',
  '2026-01-02T00:00:00Z','sent','2026-01-02T01:00:00Z','2026-01-02T01:01:00Z','{"ids":["1"],"sentAt":"2026-01-02T01:00:00Z"}');
INSERT INTO desk_observations(delivery_id,metric,boundary,observed_at,value,source)
VALUES('old-delivery','views','2026-01-03T00:00:00Z','2026-01-03T00:00:00Z',42,'api');
