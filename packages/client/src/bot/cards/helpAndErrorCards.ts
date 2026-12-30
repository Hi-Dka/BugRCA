import { type CardBuilder } from '@bugrca/shared';
import { stripPlainBackticks } from '@bugrca/shared';
import { type GroupRole, type ParsedFeishuCommand } from '../types';
import { buildBugCard } from './bugCard';
import { type HelpCardOptions } from './types';

/**
 * Builds the unified Feishu Card JSON 2.0 help card listing supported role-scoped group commands.
 */
export function buildHelpCard(
    createCard: () => CardBuilder,
    options: HelpCardOptions = {},
): CardBuilder {
    const isCollaborator = options.role === 'collaborator';
    const headerColor = options.color === 'orange' ? 'orange' : 'wathet';
    const card = createCard()
        .setTitle(
            isCollaborator ? 'BugRCA 群聊指令说明（协作者）' : 'BugRCA 群聊指令说明',
            headerColor,
        )
        .setIcon(headerColor === 'orange' ? 'warning_outlined' : 'info_outlined', headerColor)
        .setWidthMode('default')
        .setSubtitle(
            isCollaborator
                ? '可查询 Bug 进度并参与群内追问（只读协作权限）'
                : '支持 Bug 根因分析、会话控制与群协作者授权',
        )
        .addHeaderTag(isCollaborator ? '协作者' : '项目管理员', isCollaborator ? 'blue' : 'green');

    if (options.notice && options.notice.trim().length > 0) {
        card.addMarkdown(stripPlainBackticks(options.notice.trim())).addDivider();
    }

    if (isCollaborator) {
        card.addMarkdown(
            [
                '**单条 Bug 查询与追问**',
                '- **@机器人 bugid status**：查看单条 Bug 禅道最新状态与本地进度',
                '- **@机器人 bugid 你的问题**：对已分析的 Bug 继续追问',
            ].join('\n'),
        )
            .addDivider()
            .addMarkdown(
                [
                    '**群聊列表与帮助**',
                    '- **@机器人 status** 或 **@机器人 list**：合并查看禅道指派与本地会话状态',
                    '- **@机器人 list active / failed / closed / all**：按状态筛选 Bug 列表',
                    '- **@机器人 id**：查看当前群 Chat ID',
                    '- **@机器人 help**：显示本使用指南',
                ].join('\n'),
            )
            .addNote(
                '快捷用法：直接引用回复 Bug 卡片即可追问（协作者角色不支持 analysis / force / close 或 member 管理）。',
            );
    } else {
        card.addMarkdown(
            [
                '**单条 Bug 操作与追问**',
                '- **@机器人 bugid status**：查看单条 Bug 禅道最新状态与本地进度',
                '- **@机器人 bugid analysis**：检查禅道状态并开始根因分析',
                '- **@机器人 bugid force**：强制启动分析或锁定会话（不自动关闭）',
                '- **@机器人 bugid close**：中断当前任务并关闭会话',
                '- **@机器人 bugid 你的问题**：在已有会话中继续向 Agent 追问',
            ].join('\n'),
        )
            .addDivider()
            .addMarkdown(
                [
                    '**群聊列表与群管理**',
                    '- **@机器人 status** 或 **@机器人 list**：合并查看禅道指派与本地会话状态',
                    '- **@机器人 list active / failed / closed / all**：按状态筛选 Bug 列表',
                    '- **@机器人 id**：查看当前群 Chat ID',
                    '- **@机器人 claim 口令**：绑定或恢复当前群的本地 BugRCA 实例',
                    '- **@机器人 member add @同事 / remove @同事 / list**：管理本群协作者权限',
                    '- **@机器人 help**：显示本使用指南',
                ].join('\n'),
            )
            .addNote(
                '快捷用法：直接引用回复 Bug 卡片即可追问或回复 analysis / force / close（群内命令无需 / 前缀）。',
            );
    }

    return card;
}

/**
 * Builds guidance cards for unrecognized or malformed Feishu group messages using the unified help layout.
 */
export function buildFormatErrorCard(
    createCard: () => CardBuilder,
    invalid: Extract<ParsedFeishuCommand, { kind: 'invalid' }>,
    bugUrl?: string,
    options?: {
        role?: GroupRole | undefined;
    },
): CardBuilder {
    const isCollaborator = options?.role === 'collaborator';
    if (invalid.reason === 'missing_action' && invalid.bugId !== undefined) {
        const commands = isCollaborator
            ? [
                  `- @机器人 ${invalid.bugId} status：查看该 Bug 实时状态与目录信息`,
                  `- @机器人 ${invalid.bugId} 你的问题：与 Agent 继续对话`,
              ]
            : [
                  `- @机器人 ${invalid.bugId} status：查看该 Bug 实时状态与目录信息`,
                  `- @机器人 ${invalid.bugId} analysis：检查状态并开始分析`,
                  `- @机器人 ${invalid.bugId} force：强制开启或锁定会话`,
                  `- @机器人 ${invalid.bugId} close：强制中断并关闭会话`,
                  `- @机器人 ${invalid.bugId} 你的问题：与 Agent 继续对话`,
              ];
        return buildBugCard(createCard, {
            bugId: invalid.bugId,
            color: 'orange',
            icon: 'warning_outlined',
            widthMode: 'default',
            headerTags: [{ text: '指令提示', color: 'orange' }],
            ...(bugUrl !== undefined && { bugUrl }),
            markdown: ['请在 Bug 编号后补充操作指令或对话内容：', ...commands].join('\n'),
        });
    }

    if (invalid.reason === 'invalid_list_filter') {
        const badToken = invalid.invalidFilter ? stripPlainBackticks(invalid.invalidFilter) : '';
        return buildHelpCard(createCard, {
            color: 'orange',
            role: options?.role,
            notice: badToken
                ? `不支持的列表筛选参数：${badToken}`
                : '不支持的列表筛选参数，请参考以下可用指令：',
        });
    }

    if (invalid.reason === 'non_text') {
        return buildHelpCard(createCard, {
            color: 'orange',
            role: options?.role,
            notice: '当前仅支持文本消息，请参考以下群聊指令发送：',
        });
    }

    if (invalid.reason === 'invalid_bug_id') {
        return buildHelpCard(createCard, {
            color: 'orange',
            role: options?.role,
            notice: 'Bug 编号必须为正整数（例如 @机器人 59888 status），请参考以下指令格式：',
        });
    }

    if (invalid.reason === 'slash_command_disallowed') {
        return buildHelpCard(createCard, {
            color: 'orange',
            role: options?.role,
            notice: '群聊命令已取消 / 前缀，请直接 @机器人 后输入指令（例如 @机器人 status 或 @机器人 59888 analysis）：',
        });
    }

    if (invalid.reason === 'missing_claim_token' || invalid.reason === 'invalid_claim_command') {
        return buildHelpCard(createCard, {
            color: 'orange',
            role: options?.role,
            notice: 'claim 绑定指令格式：@机器人 claim 口令',
        });
    }

    if (invalid.reason === 'invalid_member_command' || invalid.reason === 'missing_member_target') {
        return buildHelpCard(createCard, {
            color: 'orange',
            role: options?.role,
            notice: '成员管理指令格式：@机器人 member add @同事、@机器人 member remove @同事 或 @机器人 member list',
        });
    }

    if (invalid.reason === 'unknown_command') {
        return buildHelpCard(createCard, {
            color: 'blue',
            role: options?.role,
            notice: '未匹配到明确指令，以下为当前群聊可用指令（无需 / 前缀）：',
        });
    }

    return buildHelpCard(createCard, {
        role: options?.role,
        ...(invalid.reason === 'empty' && {
            color: 'orange',
            notice: '请输入具体的指令或追问内容：',
        }),
    });
}
