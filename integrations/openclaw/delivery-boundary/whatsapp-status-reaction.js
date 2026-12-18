async function createWhatsAppStatusReactionController(params) {
	if (!params.msg.event.id) return null;
	if ((params.cfg.messages?.statusReactions)?.enabled !== true) return null;
	const eligibility = await resolveWhatsAppReactionEligibility({
		cfg: params.cfg,
		msg: params.msg,
		agentId: params.agentId,
		sessionKey: params.sessionKey,
		verbose: params.verbose
	});
	if (eligibility.status === "disabled") return null;
	const { chatId, messageId, emoji: initialEmoji, reactionOptions } = eligibility;
	// Amadeus: once a contextual emoji is chosen, every reaction write from the
	// controller's serialized chain lands that emoji, so the terminal state is
	// contextual and ordered after all queued stages (no ✅ or 👀 restore).
	let terminalEmoji;
	const controller = createStatusReactionController({
		enabled: true,
		adapter: {
			setReaction: async (emoji) => {
				// Empty stall stages preserve the last reaction. Only clearReaction may remove it.
				if (emoji === "") return;
				await sendReactionWhatsApp(chatId, messageId, terminalEmoji ?? emoji, reactionOptions);
			},
			clearReaction: async () => {
				await sendReactionWhatsApp(chatId, messageId, "", reactionOptions);
			}
		},
		initialEmoji,
		// File-edit/read/exec tools share the coding category; show a thought bubble instead of a notebook.
		emojis: { stallSoft: "", stallHard: "", coding: "\u{1F4AD}" },
		// Keep OpenClaw default ~700ms debounce so 👀→🧠 do not flash over each other.
		// Tool emoji still lands via allowToolLifecycleWhenProgressHidden + setTool.
		onError: (err) => {
			logVerbose(`WhatsApp status-reaction error for chat ${chatId}/${messageId}: ${String(err)}`);
		}
	});
	controller.finishWithContextual = (emoji) => {
		terminalEmoji = emoji;
		return controller.setDone();
	};
	return controller;
}
