// Whether anything else in the team points at material record `r`. A draft that nothing references can be removed
// outright, by the retention job or by its author; candidate facts are metric history and do not count.
const references=(column)=>"jsonb_path_exists("+column+",'$.** ? (@ == $id)',jsonb_build_object('id',r.id))"
export const retainedDraft=`EXISTS (
  SELECT 1 FROM desk_records item WHERE item.team_id=r.team_id AND item.id<>r.id AND ${references('item.data')}
  UNION ALL SELECT 1 FROM desk_versions v WHERE v.team_id=r.team_id AND v.id<>r.id AND ${references('v.snapshot')}
  UNION ALL SELECT 1 FROM desk_material_captures c WHERE c.team_id=r.team_id AND c.material_id=r.id
  UNION ALL SELECT 1 FROM desk_material_feedback f WHERE f.team_id=r.team_id AND f.material_id=r.id
  UNION ALL SELECT 1 FROM desk_material_flags f WHERE f.team_id=r.team_id AND f.material_id=r.id
  UNION ALL SELECT 1 FROM desk_evaluation_items e WHERE e.team_id=r.team_id AND e.material_id=r.id
  UNION ALL SELECT 1 FROM desk_ranking_adjustments a WHERE a.team_id=r.team_id AND a.material_id=r.id
  UNION ALL SELECT 1 FROM desk_demands d WHERE d.team_id=r.team_id AND d.material_id=r.id
  UNION ALL SELECT 1 FROM desk_review_points p WHERE p.team_id=r.team_id AND p.target_kind='material' AND p.target_id=r.id
  UNION ALL SELECT 1 FROM desk_issues i WHERE i.team_id=r.team_id AND i.target_kind='material' AND i.target_id=r.id
  UNION ALL SELECT 1 FROM desk_proposals p WHERE p.team_id=r.team_id AND p.target->>'materialId'=r.id
  UNION ALL SELECT 1 FROM desk_makings m WHERE m.team_id=r.team_id AND ${references('m.plan')}
  UNION ALL SELECT 1 FROM desk_recommendations q WHERE q.team_id=r.team_id AND
    (${references('q.candidates')} OR ${references('q.items')} OR ${references('q.try_new')} OR ${references('q.chosen')})
  UNION ALL SELECT 1 FROM generation_queue g WHERE g.team_id=r.team_id AND g.status IN ('queued','running') AND
    (g.record_id=r.id OR ${references('g.options')} OR ${references('g.result')})
)`
