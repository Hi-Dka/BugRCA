import { type MessageEvent } from '@bugrca/shared';
import { isEmailDomainAllowed, isValidCorporateEmail } from '../config';
import { normalizeGatewayEmail } from '../store';
import { buildNoticeCard } from './cards';
import { type GatewayGroupCommand } from './commandParser';
import { type TenantGuard } from './TenantGuard';
import { type GatewayControlContext } from './types';

type MemberCommand = Extract<GatewayGroupCommand, { kind: 'member' }>;

/**
 * Handles `@bot member <add|remove|list>` commands inside bound project groups,
 * enforcing Project Admin (`owner`) authority and enterprise tenant/domain boundaries.
 */
export class GroupMemberHandler {
    /**
     * Creates a `GroupMemberHandler` for managing authorized collaborators in bound project groups.
     *
     * @param ctx - Shared gateway control context.
     * @param tenantGuard - Enterprise tenant isolation guard used to validate mentioned targets.
     * @param replyUnboundNotice - Callback invoked when a member command is sent in an unbound group.
     */
    constructor(
        private readonly ctx: GatewayControlContext,
        private readonly tenantGuard: TenantGuard,
        private readonly replyUnboundNotice: (
            event: MessageEvent,
            senderOpenId: string | undefined,
            senderUserId: string | undefined,
        ) => Promise<void>,
    ) {}

    /**
     * Replies to a malformed `@bot member` command with an unbound notice, an owner-only permission error, or the member command usage hint.
     *
     * @param event - Incoming group message event with invalid member command syntax.
     * @param senderOpenId - Optional trimmed Feishu OpenID of the sender.
     * @param senderUserId - Optional trimmed Feishu user ID of the sender.
     */
    async handleInvalidSyntax(
        event: MessageEvent,
        senderOpenId: string | undefined,
        senderUserId: string | undefined,
    ): Promise<void> {
        const binding = this.ctx.config.store.getGroupBinding(event.chatId);
        if (!binding) {
            await this.replyUnboundNotice(event, senderOpenId, senderUserId);
            return;
        }
        const role = senderOpenId
            ? this.ctx.config.store.getGroupMemberRole(event.chatId, senderOpenId)
            : undefined;
        if (role !== 'owner') {
            await this.replyNotice(
                event,
                '权限不足（仅群项目管理员可执行）',
                'orange',
                '仅当前群的项目管理员（Owner）可管理群成员。',
            );
            return;
        }
        await this.replyNotice(event, '成员管理格式提示', 'orange', [
            '支持以下成员管理命令：',
            '- @机器人 member add @同事',
            '- @机器人 member remove @同事',
            '- @机器人 member list',
        ]);
    }

    /**
     * Executes a parsed `@bot member <add|remove|list>` command after verifying group binding and Project Admin (`owner`) authority.
     *
     * @param event - Incoming group message event.
     * @param parsed - Parsed `MemberCommand` containing the action and target mentions or identifiers.
     * @param senderOpenId - Optional trimmed Feishu OpenID of the command sender.
     */
    async handleCommand(
        event: MessageEvent,
        parsed: MemberCommand,
        senderOpenId: string | undefined,
    ): Promise<void> {
        const binding = this.ctx.config.store.getGroupBinding(event.chatId);
        if (!binding) {
            await this.replyUnboundNotice(event, senderOpenId, event.sender?.userId);
            return;
        }

        const role = senderOpenId
            ? this.ctx.config.store.getGroupMemberRole(event.chatId, senderOpenId)
            : undefined;
        if (role !== 'owner') {
            await this.replyNotice(
                event,
                '权限不足（仅群项目管理员可执行）',
                'orange',
                '仅当前群的项目管理员（Owner）可管理成员权限。',
            );
            return;
        }

        if (parsed.action === 'list') {
            const members = this.ctx.config.store.listGroupMembers(event.chatId);
            const lines = members.map((m) => {
                const label = m.role === 'owner' ? '项目管理员' : '协作者';
                const namePart = m.displayName ? ` (${m.displayName})` : '';
                return `- [${label}] ${m.openId}${namePart}`;
            });
            await this.replyNotice(event, `本群授权成员列表（${members.length}）`, 'blue', lines);
            return;
        }

        const { targets, rejectedReasons } = await this.resolveTargets(parsed);
        if (targets.length === 0) {
            await this.replyNotice(
                event,
                rejectedReasons.length > 0 ? '成员校验未通过' : '未识别到目标成员',
                'orange',
                rejectedReasons.length > 0
                    ? rejectedReasons
                    : '请直接 @内部同事（例如 @机器人 member add @张三）或提供其 ou_ 开头的 OpenID。',
            );
            return;
        }

        const results: string[] = [...rejectedReasons];
        for (const target of targets) {
            const label = target.displayName
                ? `${target.displayName} (${target.openId})`
                : target.openId;
            if (parsed.action === 'add') {
                const added = this.ctx.config.store.addGroupMember({
                    chatId: event.chatId,
                    openId: target.openId,
                    userId: target.userId,
                    displayName: target.displayName,
                    addedByOpenId: senderOpenId!,
                });
                results.push(added.ok ? `- 已添加协作者：${label}` : `- 保留为项目管理员：${label}`);
            } else {
                const removed = this.ctx.config.store.removeGroupMember(event.chatId, target.openId);
                if (removed.ok) {
                    results.push(`- 已移除协作者：${label}`);
                } else if (removed.reason === 'cannot_remove_owner') {
                    results.push(`- 无法移除项目管理员本人：${label}`);
                } else {
                    results.push(`- 未在授权名单中：${label}`);
                }
            }
        }

        await this.replyNotice(
            event,
            parsed.action === 'add' ? '成员授权已更新' : '成员移除已处理',
            'green',
            results,
        );
    }

    /**
     * Resolves target mentions, `ou_` OpenIDs, and corporate emails from a member command into validated OpenID targets while collecting rejection reasons.
     * Enforces tenant checks on mentioned users when adding and corporate email domain checks plus directory lookups for email targets.
     *
     * @param parsed - Parsed `MemberCommand` containing target mentions and raw identifiers.
     * @returns An object with resolved `targets` and human-readable `rejectedReasons` lines.
     */
    private async resolveTargets(parsed: MemberCommand): Promise<{
        targets: Array<{ openId: string; userId?: string; displayName?: string }>;
        rejectedReasons: string[];
    }> {
        const targets: Array<{ openId: string; userId?: string; displayName?: string }> = [];
        const rejectedReasons: string[] = [];

        for (const mention of parsed.targetMentions) {
            const label = mention.name || mention.openId || mention.key;
            if (parsed.action === 'add' && !this.tenantGuard.isTenantKeyAllowed(mention.tenantKey)) {
                rejectedReasons.push(`- 拒绝外部租户成员：${label}`);
                continue;
            }
            if (mention.openId?.trim()) {
                const entry: { openId: string; userId?: string; displayName?: string } = {
                    openId: mention.openId.trim(),
                };
                if (mention.userId !== undefined) entry.userId = mention.userId;
                if (mention.name !== undefined) entry.displayName = mention.name;
                targets.push(entry);
            }
        }

        for (const rawId of parsed.targetIdentifiers) {
            const trimmed = rawId.trim();
            if (trimmed.startsWith('ou_')) {
                targets.push({ openId: trimmed });
            } else if (isValidCorporateEmail(trimmed)) {
                const normalizedEmail = normalizeGatewayEmail(trimmed);
                if (!isEmailDomainAllowed(normalizedEmail, this.ctx.allowedEmailDomains)) {
                    rejectedReasons.push(`- 拒绝非企业域名邮箱：${normalizedEmail}`);
                    continue;
                }
                const byEmail = this.ctx.config.store.getUserByEmail(normalizedEmail);
                if (byEmail?.feishuOpenId) {
                    targets.push({ openId: byEmail.feishuOpenId });
                } else {
                    const lookup = await this.ctx.lookupInternalOpenId(normalizedEmail);
                    if (lookup.ok) {
                        targets.push({ openId: lookup.openId });
                    } else {
                        rejectedReasons.push(`- 未在企业通讯录查到成员：${normalizedEmail}`);
                    }
                }
            }
        }

        return { targets, rejectedReasons };
    }

    /**
     * Replies to a group message with a formatted notice card and records the outbound message in the gateway store.
     *
     * @param event - Message event to reply to.
     * @param title - Card header title.
     * @param color - Card header color theme.
     * @param markdown - Markdown body string or array of lines joined with newlines.
     */
    private async replyNotice(
        event: MessageEvent,
        title: string,
        color: 'blue' | 'green' | 'orange' | 'red',
        markdown: string | readonly string[],
    ): Promise<void> {
        await this.ctx.replyCardAndRecord(
            event.messageId,
            event.chatId,
            buildNoticeCard(() => this.ctx.config.feishu.createCard(), title, color, markdown),
        );
    }
}
