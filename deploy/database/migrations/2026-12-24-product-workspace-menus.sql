-- Align product workspaces with the operator menu catalog.
-- @package @vxture/platform-database
-- @layer Infrastructure
-- @category migration
-- @author AI-Generated
-- @date 2026-11-29
BEGIN;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM admin.operator_permission WHERE perm_code='opera.menu.product_management')
     OR NOT EXISTS (SELECT 1 FROM admin.operator_account WHERE username='systemadmin') THEN
    RAISE EXCEPTION 'Product menu catalog prerequisites missing';
  END IF;
END $$;
UPDATE admin.operator_permission SET perm_name='产品',updated_at=now()
 WHERE perm_code='opera.menu.product_management' AND perm_name='产品管理';
UPDATE admin.operator_permission SET perm_name='产品管理',updated_at=now()
 WHERE perm_code='opera.menu.product_catalog' AND perm_name='产品目录';
INSERT INTO admin.operator_permission
 (perm_code,perm_type,perm_name,perm_name_key,parent_id,route_path,is_system,
  description,description_key,sort,created_by,updated_by)
SELECT 'opera.menu.product_integration','menu','产品接入',
 'catalog.ops.opera.menu.product_integration.name',p.id,'/product/integration',true,
 '产品接入','catalog.ops.opera.menu.product_integration.desc',15,s.id,s.id
FROM admin.operator_permission p CROSS JOIN admin.operator_account s
WHERE p.perm_code='opera.menu.product_management' AND s.username='systemadmin'
ON CONFLICT(perm_code) DO UPDATE SET parent_id=excluded.parent_id,route_path=excluded.route_path,
 perm_type=excluded.perm_type,sort=excluded.sort,updated_at=now();
-- Preserve existing product-management audiences; introduce no API capability.
INSERT INTO admin.operator_role_permission(role_id,permission_id,is_system,created_by)
SELECT DISTINCT rp.role_id,n.id,rp.is_system,s.id
FROM admin.operator_role_permission rp
JOIN admin.operator_permission old ON old.id=rp.permission_id
CROSS JOIN admin.operator_permission n CROSS JOIN admin.operator_account s
WHERE old.perm_code='opera.menu.product_catalog'
 AND n.perm_code='opera.menu.product_integration' AND s.username='systemadmin'
ON CONFLICT(role_id,permission_id) DO NOTHING;
COMMIT;
