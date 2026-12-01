-- Product-level resource policy; observation requires no synthetic quota.
-- @package @vxture/platform-database
-- @layer Infrastructure
-- @category migration
-- @author AI-Generated
-- @date 2026-12-01
BEGIN;
SET LOCAL lock_timeout='1s';
ALTER TABLE product.platform_metrics ADD COLUMN IF NOT EXISTS quota_policy varchar(16) NOT NULL DEFAULT 'hard' CHECK(quota_policy IN ('observe','hard'));
ALTER TABLE product.platform_metrics ADD COLUMN IF NOT EXISTS provider_audience varchar(64);
GRANT UPDATE (quota_policy,provider_audience) ON product.platform_metrics TO platform_svc;
ALTER TABLE metering.operations_attempt_items ALTER COLUMN period_id DROP NOT NULL;
ALTER TABLE metering.operations_attempt_items ADD COLUMN IF NOT EXISTS quota_policy varchar(16) NOT NULL DEFAULT 'hard' CHECK(quota_policy IN ('observe','hard'));
DO $$ BEGIN
 IF NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='metering.operations_attempt_items'::regclass AND conname='operations_attempt_items_check') THEN
 ALTER TABLE metering.operations_attempt_items ADD CONSTRAINT operations_attempt_items_check CHECK(period_id IS NOT NULL OR quota_policy='observe');
 END IF;
END $$;

-- Registry policy applies equally to tenant and operations callers.
UPDATE product.platform_metrics SET quota_policy='observe',provider_audience='runos' WHERE metric_key='runos.call';
UPDATE product.platform_metrics SET provider_audience='runos' WHERE metric_key='runos.sandbox_mb_ms';
UPDATE product.platform_metrics SET provider_audience='atlas' WHERE metric_key='ai.credit';

CREATE OR REPLACE FUNCTION admin.lock_operations_execution(execution_id uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE e record; g record; v_product uuid; v_environment text;
BEGIN
 SELECT x.*,s.product_id,s.environment INTO e
 FROM metering.operations_executions x JOIN metering.cost_subjects s ON s.id=x.subject_id
 WHERE x.id=execution_id AND x.expires_at>clock_timestamp() AND s.kind='product_operations' AND s.enabled;
 IF NOT FOUND THEN RETURN false; END IF;
 v_product:=e.product_id; v_environment:=e.environment;
 PERFORM c.client_id FROM appoidc.oidc_clients c
 JOIN product.products p ON p.id=c.product_id
 JOIN admin.product_operations o ON o.product_id=p.id
 JOIN admin.operations_execution_profiles x ON x.client_id=c.client_id
 WHERE c.client_id=e.client_id AND c.status='active' AND c.client_kind='product'
 AND c.realm='workforce' AND c.token_endpoint_auth_method='client_secret_basic'
 AND c.product_id=v_product AND c.release_channel=v_environment
 AND p.layer IN ('L2','L3') AND p.status='active' AND p.deleted_at IS NULL
 AND o.enabled AND x.enabled
 FOR SHARE OF c,p,o,x;
 IF NOT FOUND THEN RETURN false; END IF;
 PERFORM p.audience FROM admin.operations_provider_profiles p
 JOIN appoidc.oidc_clients c ON c.client_id=p.audience
 WHERE p.audience=e.audience AND p.enabled AND p.profile='cost-subject-v1'
 AND c.status='active' AND c.client_kind='platform' FOR SHARE OF p,c;
 IF NOT FOUND THEN RETURN false; END IF;
 PERFORM m.operator_id FROM admin.product_operations_members m
 JOIN admin.operator_account a ON a.id=m.operator_id
 WHERE m.product_id=v_product AND m.role='owner' AND m.revoked_at IS NULL
 AND a.status='active' AND a.deleted_at IS NULL AND a.is_workforce_visible
 ORDER BY m.operator_id LIMIT 1 FOR SHARE OF m,a;
 IF NOT FOUND THEN RETURN false; END IF;
 IF e.task_grant_id IS NOT NULL THEN
  SELECT * INTO g FROM admin.operations_task_grants
  WHERE id=e.task_grant_id AND client_id=e.client_id AND product_id=v_product
  AND operations_task_grants.environment=v_environment AND kind=e.actor_kind
  AND revoked_at IS NULL AND expires_at>clock_timestamp()
  AND e.audience=ANY(audiences) AND (task_id IS NULL OR task_id=e.task_id) FOR SHARE;
  IF NOT FOUND THEN RETURN false; END IF;
  IF e.actor_kind='employee_delegated' AND
    (g.employee_id IS DISTINCT FROM e.employee_id OR g.session_id IS DISTINCT FROM e.session_id)
    THEN RETURN false; END IF;
 END IF;
 IF e.actor_kind IN ('employee','employee_delegated') THEN
  PERFORM m.operator_id FROM admin.product_operations_members m
  JOIN admin.operator_account a ON a.id=m.operator_id
  WHERE m.product_id=v_product AND m.operator_id=e.employee_id AND m.revoked_at IS NULL
  AND a.status='active' AND a.deleted_at IS NULL AND a.is_workforce_visible FOR SHARE OF m,a;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM s.sid FROM session.auth_sessions s JOIN session.oidc_session_clients b ON b.sid=s.sid
  WHERE s.sid=e.session_id AND s.user_id=e.employee_id AND s.realm='workforce'
  AND s.status='active' AND s.expires_at>clock_timestamp()
  AND b.client_id=e.client_id AND b.release_channel=v_environment FOR SHARE OF s,b;
  IF NOT FOUND THEN RETURN false; END IF;
 END IF;
 -- This row lock also serializes disabling the cost subject with dispatch.
 PERFORM id FROM metering.cost_subjects WHERE id=e.subject_id AND enabled FOR SHARE;
 RETURN FOUND;
END $$;


CREATE INDEX IF NOT EXISTS idx_usage_operations_subject_metric ON metering.usage_events(cost_subject_id,metric_key) INCLUDE(total_amount) WHERE cost_subject_id IS NOT NULL;
COMMIT;
