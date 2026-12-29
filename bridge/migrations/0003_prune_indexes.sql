-- 消除每分钟 sweep() 清理 30 天历史 delivered / dead 记录时的无索引回表扫描
CREATE INDEX IF NOT EXISTS bridge_prune_delivered ON bridge_deliveries(delivered_at) WHERE state = 'delivered' AND needs_cleanup = 0;
CREATE INDEX IF NOT EXISTS bridge_prune_dead ON bridge_deliveries(received_at) WHERE state = 'dead' AND needs_cleanup = 0;
