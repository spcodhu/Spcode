/**
 * 上下文与压缩设置：时效压缩阈值（时间/条数）、群聊背景回补窗口、时间锚点时区。
 * 经 adminPutConfig 保存；sanitize 在服务端兜底校验。
 */

import { Alert, Button, Form, Input, InputNumber, Typography } from "@arco-design/web-react";
import type { SuperAgentConfig } from "@spcode/shared/superagent";
import { useCallback, useEffect, useState } from "react";
import { client } from "./api";
import { readCache, refreshCache, SETTINGS_KEYS } from "./settings-cache";
import { SettingsPageHeader, SettingsPanel, SettingsSkeleton } from "./settings-ui";
import { useStore } from "./store";

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function ContextSettings() {
  const showToast = useStore((state) => state.showToast);
  const cached = readCache<SuperAgentConfig>(SETTINGS_KEYS.context);
  const [loading, setLoading] = useState(!cached);
  const [saving, setSaving] = useState(false);
  const [maxAge, setMaxAge] = useState(cached?.compactionMaxAgeHours ?? 12);
  const [maxTurns, setMaxTurns] = useState(cached?.compactionMaxTurns ?? 30);
  const [backfill, setBackfill] = useState(cached?.contextBackfillHours ?? 48);
  const [maxMessages, setMaxMessages] = useState(cached?.contextMaxMessages ?? 50);
  const [timezone, setTimezone] = useState(cached?.timezone ?? "Asia/Shanghai");

  const load = useCallback(async () => {
    try {
      const data = await refreshCache(SETTINGS_KEYS.context, () => client.adminConfig());
      setMaxAge(data.compactionMaxAgeHours);
      setMaxTurns(data.compactionMaxTurns);
      setBackfill(data.contextBackfillHours);
      setMaxMessages(data.contextMaxMessages);
      setTimezone(data.timezone);
    } catch (error) {
      showToast(messageOf(error));
    } finally {
      setLoading(false);
    }
  }, [showToast]);

  useEffect(() => {
    void load();
  }, [load]);

  const save = async () => {
    setSaving(true);
    try {
      await client.adminPutConfig({
        compactionMaxAgeHours: maxAge,
        compactionMaxTurns: maxTurns,
        contextBackfillHours: backfill,
        contextMaxMessages: maxMessages,
        timezone: timezone.trim() || "Asia/Shanghai",
      });
      showToast("上下文设置已保存");
      await load();
    } catch (error) {
      showToast(messageOf(error));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div data-testid="settings-context">
      <SettingsPageHeader
        title="上下文与压缩"
        description="控制会话的时间感知与上下文压缩：长间隔/过多轮次自动折叠旧对话，群聊背景回补窗口，以及时间锚点时区。"
      />
      {loading ? (
        <SettingsSkeleton />
      ) : (
        <>
          <SettingsPanel
            title="时效压缩"
            description="距上次活动超过设定小时数，或距上次压缩超过设定用户轮次时，自动压缩旧上下文并把新消息按新话题处理。设为 0 禁用对应触发。"
          >
            <Alert
              className="mb-4"
              type="info"
              content="压缩会调用模型生成摘要（产生少量费用）；短对话可能不实际折叠，但仍会注入时间断点提示以保证语义正确。token 触发的自动压缩始终作为兜底。"
            />
            <Form layout="vertical">
              <Form.Item label="长间隔压缩阈值（小时）">
                <InputNumber
                  data-testid="compaction-max-age"
                  value={maxAge}
                  min={0}
                  max={720}
                  onChange={(value) => setMaxAge(Number(value ?? 0))}
                />
              </Form.Item>
              <Form.Item label="条数压缩阈值（用户轮次）">
                <InputNumber
                  data-testid="compaction-max-turns"
                  value={maxTurns}
                  min={0}
                  max={1000}
                  onChange={(value) => setMaxTurns(Number(value ?? 0))}
                />
              </Form.Item>
            </Form>
          </SettingsPanel>

          <SettingsPanel
            title="群聊背景回补"
            description="@ 触发时回拉多久内的群历史作为背景上下文，以及背景块最多保留的消息条数。"
          >
            <Form layout="vertical">
              <Form.Item label="历史回补窗口（小时）">
                <InputNumber
                  data-testid="context-backfill-hours"
                  value={backfill}
                  min={1}
                  max={168}
                  onChange={(value) => setBackfill(Number(value ?? 48))}
                />
              </Form.Item>
              <Form.Item label="背景消息上限（条）">
                <InputNumber
                  data-testid="context-max-messages"
                  value={maxMessages}
                  min={1}
                  max={200}
                  onChange={(value) => setMaxMessages(Number(value ?? 50))}
                />
              </Form.Item>
            </Form>
          </SettingsPanel>

          <SettingsPanel title="时间锚点时区" description="当前时间锚点与消息时间戳所用的 IANA 时区。">
            <Form layout="vertical">
              <Form.Item label="时区">
                <Input
                  data-testid="context-timezone"
                  value={timezone}
                  onChange={setTimezone}
                  placeholder="Asia/Shanghai"
                />
              </Form.Item>
            </Form>
            <Typography.Text type="secondary" className="text-xs">
              非法时区会自动回落 Asia/Shanghai。
            </Typography.Text>
          </SettingsPanel>

          <Button data-testid="save-context" type="primary" loading={saving} onClick={() => void save()}>
            保存设置
          </Button>
        </>
      )}
    </div>
  );
}
