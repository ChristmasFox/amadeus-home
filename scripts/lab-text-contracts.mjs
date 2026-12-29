// Assertions for non-linguistic operations. Each applies in one named scope.
// IDs refer to docs/LAB_TEXT_AUDIT.md. Named patterns are part of the assertion.
export const contracts = [
  { audit: "1,41", file: "plugins/amadeus/src/market/symbols.ts", scope: "normalizeSymbol",
    purpose: "行情工具只解析显式证券代码和交易所后缀，指数显示名来自代码表。", checks: [
      ["indexLabels.get(symbol)"],
      ["/^[A-Z][A-Z0-9.-]{0,14}\\.US$/u.test(symbol)"],
    ] },
  { audit: "2", file: "plugins/amadeus/src/memory-store.ts", scope: "rememberFact",
    purpose: "按原文精确取回模型已给出的日程结构，未命中不猜星期或游戏。", checks: [
      ["slots.get(text)"],
    ] },
  { audit: "3", file: "plugins/amadeus/src/animated-sticker.ts", scope: "registerAnimatedSticker",
    purpose: "动画贴纸网关只公开指定错误码，避免把内部异常原文交给调用方。", checks: [
      ["/^(invalid_request|invalid_encoding|invalid_sticker_size|invalid_animation|mayuri_unavailable|missing_receipt)$/.test(error.message)"],
    ] },
  { audit: "4-10", file: "plugins/amadeus/src/animation-status.ts", scope: "animationFailure",
    purpose: "动画任务依据内部异常代码确定取消、参考图、配置、格式及尺寸状态。", checks: [
      ["error.message === 'expired_turn'"],
      ["error.message === 'animation_reference_missing'"],
      ["error.message.startsWith('animation_reference_')"],
      ["error.message === 'animation_image_model_unconfigured'"],
      ["error.message === 'animation_gif_invalid'"],
      ["error.message === 'animation_image_format'"],
      ["error.message === 'animation_size'"],
    ] },
  { audit: "11", file: "plugins/amadeus/src/association-updates.ts", scope: "interpret",
    purpose: "自动记忆必须能在本轮原文中找到模型提供的完整引文。", checks: [
      ["body.includes(f.quote)"],
    ] },
  { audit: "12", file: "plugins/amadeus/src/association-updates.ts", scope: "interpret",
    purpose: "读取已持久化的预约状态前缀和 ISO 日期，只补时间说明，不从本轮话语推断计划。", checks: [
      ["/^(计划于|已于|已取消|提到)(\\d{4}-\\d{2}-\\d{2})/u.exec(row.text)"],
    ] },
  { audit: "13-14", file: "plugins/amadeus/src/capabilities/habitat/local-ingress.ts", scope: "inputFrom",
    purpose: "本机入口拒绝命令前缀和控制字符，不按聊天内容选择工具。", checks: [
      ["text.startsWith('/')"],
      ["/[\\u0000-\\u0008\\u000b\\u000c\\u000e-\\u001f]/u.test(text)"],
    ] },
  { audit: "15", file: "plugins/amadeus/src/delivery-boundary.ts", scope: "isResetStatusNotice",
    purpose: "仅处理 OpenClaw 标为状态通知的重置回执，保护单次回复名额。", checks: [
      ["/^✅\\s*(?:Session reset|New session started|ACP session reset)\\b/u.test(row.text.trim())"],
    ] },
  { audit: "16-18", file: "plugins/amadeus/src/delivery-decoder.ts", scope: "leadingJsonValue",
    purpose: "识别 JSON 起始符，限制补救解析可接受的尾部字符。", checks: [
      ["text.startsWith('{')"],
      ["text.startsWith('[')"],
      ["/^[\\s\\]}]+$/u.test(trailing)"],
    ] },
  { audit: "19-23", file: "plugins/amadeus/src/delivery-decoder.ts", scope: "looksLikeProtocolText",
    purpose: "交付解码时阻止控制令牌、媒体标记和未解析的协议字段作为正文透出。", checks: [
      ["BARE_PROTOCOL_TOKEN.test(text)","/^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/iu"],
      ["/^(?:\\s*[\\[{`])/u.test(text)"],
      ["/(?:^|\\n)\\s*\\[\\[[^\\]\\r\\n]+\\]\\]/u.test(text)"],
      ["/(?:^|\\n)\\s*MEDIA\\s*:/iu.test(text)"],
      ["/(?:[\"']?(?:version|silent|parts|deliveryId|assetId|filePath|mimeType|disposition)[\"']?\\s*[:=])/iu.test(text)"],
    ] },
  { audit: "24", file: "plugins/amadeus/src/delivery-decoder.ts", scope: "assistantHistoryParts",
    purpose: "写入助手历史前排除裸协议令牌。", checks: [
      ["BARE_PROTOCOL_TOKEN.test(part.text.trim())","/^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/iu"],
    ] },
  { audit: "25-27", file: "plugins/amadeus/src/delivery-settlement.ts", scope: "settleOnce",
    purpose: "语音结算只映射合成服务的长度、超时和配置错误。", checks: [
      ["message === 'speech_text_limit'"],
      ["message === 'speech_deadline_exceeded'"],
      ["['speech_route_invalid','speech_credential_unavailable'].includes(message)"],
    ] },
  { audit: "28", file: "plugins/amadeus/src/dm-digest.ts", scope: "currentDigest",
    purpose: "区分摘要文件头与旧格式。", checks: [
      ["text.startsWith('<!-- amadeus-digest')"],
    ] },
  { audit: "29", file: "plugins/amadeus/src/dm-digest.ts", scope: "persistDigest",
    purpose: "生成摘要期间底稿只能追加，前缀有变更则放弃写回。", checks: [
      ["source.body.startsWith(initial[i]!.body)"],
    ] },
  { audit: "30", file: "plugins/amadeus/src/dm-digest.ts", scope: "onceLogger",
    purpose: "日志按完整消息去重并限制条数。", checks: [
      ["seen.has(message)"],
    ] },
  { audit: "31", file: "plugins/amadeus/src/fallback-notice.ts", scope: "isWhatsAppDirectFallbackNotice",
    purpose: "仅私聊出站层识别上游的回退通知标志及兼容旧版的固定信封头。", checks: [
      ["/^↪️ Model Fallback(?: cleared)?: /u.test(row.text)"],
    ] },
  { audit: "32-33", file: "plugins/amadeus/src/group-recall.ts", scope: "groupCue",
    purpose: "候选和提问先排除凭据、身份信息及控制字符。移除指令类词表，引用另需模型明确确认安全。", checks: [
      ["unsafe.test(prompt)","/[\\p{Cc}\\p{Cf}\\p{Zl}\\p{Zp}<>@{}\\x60]|密码|口令|密钥|验证码|身份证|手机号|住址|token|passwd|password|secret|api[-_ ]?key|https?:|www\\.|\\d{5}|[a-z0-9_-]{24}/iu"],
      ["unsafe.test(row.text.replace(/[\\r\\n]/gu, ''))","/[\\p{Cc}\\p{Cf}\\p{Zl}\\p{Zp}<>@{}\\x60]|密码|口令|密钥|验证码|身份证|手机号|住址|token|passwd|password|secret|api[-_ ]?key|https?:|www\\.|\\d{5}|[a-z0-9_-]{24}/iu"],
    ] },
  { audit: "34", file: "plugins/amadeus/src/identity.ts", scope: "resolveGroupMemberMentions",
    purpose: "只在文本含提及分隔符时解析群成员地址。", checks: [
      ["text.includes('@')"],
    ] },
  { audit: "35", file: "plugins/amadeus/src/image-assets.ts", scope: "imageReferencePrompt",
    purpose: "完整编辑约束只附加一次，编辑模式由结构化参数指定。", checks: [
      ["prompt.includes(instruction)"],
    ] },
  { audit: "36", file: "plugins/amadeus/src/image-assets.ts", scope: "registerImageAssets",
    purpose: "读取附件占位符，仅绑定与本轮可信文件路径一致的媒体。", checks: [
      ["event.prompt.matchAll(/\\[media attached(?: \\d+\\/\\d+)?: ([^\\]\\n]+)/gu)"],
    ] },
  { audit: "38", file: "plugins/amadeus/src/lab-chatter.ts", scope: "resolveChatterMentions",
    purpose: "将人设中已配置且转义的提及标记转换为已核验的收件人地址。", checks: [
      ["marker.test(out)","new RegExp(`@${tagWord.replace(/[.*+?^${}()|[\\]\\\\]/gu, '\\\\$&')}\\\\b`, 'giu')"],
    ] },
  { audit: "42-43", file: "plugins/amadeus/src/memory-store.ts", scope: "newSection",
    purpose: "追加记忆区段前补换行。", checks: [
      ["before.endsWith('\\n')"],
      ["before.endsWith('\\n\\n')"],
    ] },
  { audit: "44-47", file: "plugins/amadeus/src/memory-store.ts", scope: "managedSection",
    purpose: "校验受管区段的起止哨兵唯一且顺序正确。", checks: [
      ["content.indexOf(SECTION_START)"],
      ["content.indexOf(SECTION_END)"],
      ["content.indexOf(SECTION_START, start + 1)"],
      ["content.indexOf(SECTION_END, end + 1)"],
    ] },
  { audit: "48-52", file: "plugins/amadeus/src/memory-store.ts", scope: "managedSection",
    purpose: "拒绝非法换行和重复的版本标头，读取合法修订号。", checks: [
      ["/^\\r?\\n/u.test(body)"],
      ["body.endsWith('\\n')"],
      ["/\\r(?!\\n)|[\\u2028\\u2029]/u.test(body)"],
      ["/^\\r?\\n<!--@([a-z0-9]{8,10})-->\\r?\\n/u.exec(body)"],
      ["body.includes('<!--@', header?.[0].length ?? 0)"],
    ] },
  { audit: "53-54", file: "plugins/amadeus/src/memory-store.ts", scope: "splitSection",
    purpose: "分割记录并保留原有换行格式。", checks: [
      ["body.startsWith('\\r\\n')"],
      ["inner.match(/[^\\n]*\\n/gu)"],
    ] },
  { audit: "55", file: "plugins/amadeus/src/memory-store.ts", scope: "readGroupFacts",
    purpose: "读取群笔记须同时核对文件摘要和会话头。", checks: [
      ["content.startsWith(groupMemoryHeader(sessionKey))"],
    ] },
  { audit: "56", file: "plugins/amadeus/src/native-gif.ts", scope: "generateGif",
    purpose: "动画生成保留参考图错误类别，避免继续错误的重试。", checks: [
      ["error.message.startsWith('animation_reference_')"],
    ] },
  { audit: "57", file: "plugins/amadeus/src/notification-layout.ts", scope: "withNotificationBody",
    purpose: "独立落款按通知模板换行。", checks: [
      ["/^El Psy Kongroo\\.?$/u.test(text)"],
    ] },
  { audit: "58", file: "plugins/amadeus/src/owner-association.ts", scope: "suitable",
    purpose: "主人私聊进入记忆模型前排除密钥、验证码和标记符，记忆决定仍由模型给出。", checks: [
      ["/[\\p{Cc}\\p{Cf}\\p{Zl}\\p{Zp}<>「」“”\"\\[\\]]|验证码|身份证|密钥|token|secret/iu.test(body)"],
    ] },
  { audit: "60", file: "plugins/amadeus/src/owner.ts", scope: "legacyPresentation",
    purpose: "兼容旧版通知尾签并防止重复落款。", checks: [
      ["/El Psy Kongroo\\.\\s*$/u.test(message)"],
    ] },
  { audit: "61-62", file: "plugins/amadeus/src/private-memory.ts", scope: "groupFactSnippet",
    purpose: "在搜索器已命中的群笔记分块中定位可逐字核对的原文行，不改变检索权限或触发检索。", checks: [
      ["normalizedQuery.match(/[\\p{L}\\p{N}_]+/gu)"],
      ["chunk.text.normalize('NFC').toLowerCase().includes(phrase)"],
    ] },
  { audit: "63", file: "plugins/amadeus/src/realtime-facts.ts", scope: "webErrorCode",
    purpose: "仅为 Web 错误日志标注超时，失败预算对所有错误一致。", checks: [
      ["/timeout|timed out/iu.test(message)"],
    ] },
  { audit: "64-67", file: "plugins/amadeus/src/realtime-facts.ts", scope: "rewriteSearxngWebSearchParams",
    purpose: "SearXNG 域名与日期操作符去重，分别覆盖显式日期和相对时效。", checks: [
      ["/\\bsite:/iu.test(query)"],
      ["/\\bafter:/iu.test(query)"],
      ["/\\bafter:/iu.test(query)"],
      ["/\\bbefore:/iu.test(query)"],
    ] },
  { audit: "68-69", file: "plugins/amadeus/src/reply-links.ts", scope: "withoutForeignLinks",
    purpose: "清理未由工具签发的分享链接，并避免重复追加已核准的链接。", checks: [
      ["text.includes('/s/')"],
    ] },
  { audit: "68-69", file: "plugins/amadeus/src/reply-links.ts", scope: "applyReplyLink",
    purpose: "清理未由工具签发的分享链接，并避免重复追加已核准的链接。", checks: [
      ["part.text.includes(link!)"],
    ] },
  { audit: "72-74", file: "plugins/amadeus/src/steam/domain.ts", scope: "parseSteamReference",
    purpose: "校验 Steam 数字标识、社区链接和自定义地址格式。", checks: [
      ["STEAM_ID64.test(text)","/^7656119\\d{10}$/u"],
      ["/^(?:https?:\\/\\/)?(?:www\\.)?steamcommunity\\.com\\/(profiles|id)\\/([^/?#\\s]+)\\/?(?:[?#].*)?$/iu.exec(text)"],
      ["VANITY.test(text)","/^[A-Za-z0-9_-]{2,32}$/u"],
    ] },
  { audit: "75-76", file: "plugins/amadeus/src/sticker-jokes.ts", scope: "publicJoke",
    purpose: "贴纸素材限制长度、字符范围、控制符及提及，语义安全需另行确认。", checks: [
      ["/^[\\p{Script=Han}a-zA-Z ，。！？～、…]{3,48}$/u.test(text)"],
    ] },
  { audit: "75-76", file: "plugins/amadeus/src/sticker-jokes.ts", scope: "publicArtwork",
    purpose: "贴纸素材限制长度、字符范围、控制符及提及，语义安全需另行确认。", checks: [
      ["/[\\p{C}\\p{Zl}\\p{Zp}@]/u.test(clean)"],
    ] },
  { audit: "78", file: "plugins/amadeus/src/sticker-jokes.ts", scope: "anonymous",
    purpose: "群成员真名及称呼按规范化名单拦截，覆盖全角、空格及零宽字符。", checks: [
      ["candidate.includes(canonical(name))"],
    ] },
  { audit: "79-80", file: "plugins/amadeus/src/sticker-pack.ts", scope: "registerStickerPackPreview",
    purpose: "预览接口只公开贴纸和贴纸包可返回的错误。", checks: [
      ["/^(invalid_request|invalid_audio|invalid_animation|invalid_sticker_size|owner_unavailable|missing_receipt)$/u.test(error.message)"],
      ["/^(invalid_request|invalid_stickers|owner_unavailable|missing_receipt)$/u.test(error.message)"],
    ] },
  { audit: "81", file: "plugins/amadeus/src/sticker-publication.ts", scope: "publishStickers",
    purpose: "发送前拒绝控制标记、链接及长号码，另验模型对文案的判断。", checks: [
      ["/[<>/\\\\{}]|https?:|NO_REPLY|HEARTBEAT_OK|\\d{7}/iu.test(text.normalize('NFKC'))"],
    ] },
  { audit: "82-83", file: "plugins/amadeus/src/sticker-publication.ts", scope: "registerMainPack",
    purpose: "单图与整包发布分别限制可公开的失败状态。", checks: [
      ["['publisher_unavailable', 'invalid_sticker', 'invalid_sticker_size',\n          'missing_sticker_receipt', 'already_claimed_or_changed'].includes(error.message)"],
      ["/^(publisher_unavailable|invalid_stickers|invalid_description|invalid_publication_text|mayuri_persona_unavailable|missing_pack_receipt|missing_caption_receipt|already_claimed_or_changed)$/.test(error.message)"],
    ] },
  { audit: "84", file: "plugins/amadeus/src/sticker-render.ts", scope: "runRenderer",
    purpose: "本地渲染器拒绝控制符和分段字符。", checks: [
      ["/[\\p{C}\\p{Zl}\\p{Zp}]/u.test(text)"],
    ] },
  { audit: "85", file: "plugins/amadeus/src/sticker-sheet.ts", scope: "proofChoices",
    purpose: "仅剥离模型回复外层的 JSON 代码围栏。", checks: [
      ["/^```(?:json)?\\s*([\\s\\S]*?)\\s*```$/iu.exec(text)"],
    ] },
  { audit: "86-87", file: "plugins/amadeus/src/sticker.ts", scope: "validSticker",
    purpose: "本地字样禁止控制符，仅特定结构化编辑操作可接受空白提示。", checks: [
      ["/[\\p{C}\\p{Zl}\\p{Zp}]/u.test(p.text)"],
      ["/^ *$/u.test(p.prompt)"],
    ] },
  { audit: "88-91", file: "plugins/amadeus/src/sticker.ts", scope: "deliverSticker",
    purpose: "处理容量、分格和审校异常，依据内部错误码报告状态。", checks: [
      ["error.message === 'sticker_album_full'"],
      ["error.message === 'invalid_sticker_sheet'"],
      ["error.message === 'sticker_review_failed'"],
      ["error.message === 'invalid_sticker_review'"],
    ] },
  { audit: "92", file: "plugins/amadeus/src/task-intro.ts", scope: "taskIntro",
    purpose: "任务开场白禁止控制符、提及、链接和交付协议标记。", checks: [
      ["/[\\p{Cc}\\p{Cf}\\p{Zl}\\p{Zp}@＠<>\\[\\]`{}]|https?:|MEDIA:|NO_REPLY|HEARTBEAT_OK/iu.test(text)"],
    ] },
  { audit: "93", file: "plugins/amadeus/src/truncated-output.ts", scope: "isIncompleteJsonText",
    purpose: "检查未闭合的 JSON，避免传输截断内容泄露。", checks: [
      ["value.startsWith('{')"],
    ] },
  { audit: "94", file: "plugins/amadeus/src/voice-reply-prompt.ts", scope: "failureCode",
    purpose: "日志只记录短错误标识，其他异常统一隐藏。", checks: [
      ["/^[a-z0-9_:.-]{1,80}$/u.test(message)"],
    ] },
  { audit: "95", file: "plugins/amadeus/src/vps.ts", scope: "safeError",
    purpose: "根据供应商 HTTP 错误头区分连接错误，不回传原始异常。", checks: [
      ["/^HTTP \\d+/u.test(text)"],
    ] },
  { audit: "96-98", file: "plugins/pubg/src/telemetry-recovery.ts", scope: "download",
    purpose: "按遥测 HTTP 状态、网络异常类型确定重新取址或有限重试。", checks: [
      ["/^pubg_telemetry_http_(?:403|404|410)$/u.test(error.message)"],
      ["/^pubg_telemetry_http_(?:408|500|502|503|504)$/u.test(error.message)"],
      ["error.message === 'fetch failed'"],
    ] },
  { audit: "77", file: "plugins/amadeus/src/sticker-jokes.ts", scope: "note",
    purpose: "入选前必须核对模型批准集合包含原句，不能接受模型改写的内容。", checks: [
      ["(await approvedArt([body], review)).has(body)"],
    ] },
];
