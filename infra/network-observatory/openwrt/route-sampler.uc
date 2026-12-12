#!/usr/bin/ucode

'use strict';

import * as fs from 'fs';
import * as log from 'log';
import * as uloop from 'uloop';

const MODE = ROUTE_MODE;
const CONFIG_PATH = ROUTE_CONFIG;
const DETAIL_HOST = global.ROUTE_DETAIL_HOST ?? '';
let detailAddress = DETAIL_HOST ? '' : ROUTE_DETAIL_IP;
let resolver = null;
let retryAt = 0;

// This ImmortalWrt image has the Lua nixio binding but no ucode socket or
// multicast DNS daemon. Ask only for a local A record, on an ephemeral port.
// An ordinary snapshot poll drains the answers, never waiting for DNS.
function mdnsResolver() {
	let vm = require('lua').create();
	vm.eval(`
		local nixio = require "nixio"
		local multicast = table.concat({224, 0, 0, 251}, ".")
		local pending, sent, nextQuery, validUntil, address = nil, 0, 0, 0, ""

		-- Windows answers a QU question with the owner in the first A record.
		-- Ignore unfamiliar, indirect or ambiguous replies rather than guessing.
		function answer(data, peer, port, owner)
			if not data or port ~= 5353 or #data < 26 + #owner then return end
			if data:sub(1, 8) ~= string.char(0,0,132,0,0,0,0,1) then return end
			local n = 12 + #owner
			if data:sub(13, n):lower() ~= owner:lower() then return end
			local hi, lo, class, inet = data:byte(n+1, n+4)
			if hi ~= 0 or lo ~= 1 or (class ~= 0 and class ~= 128) or inet ~= 1 then return end
			if data:sub(n+9, n+10) ~= string.char(0,4) then return end
			local a,b,c,d = data:byte(n+11, n+14)
			if not (a == 10 or (a == 172 and b >= 16 and b < 32) or (a == 192 and b == 168)) then return end
			if peer ~= table.concat({a,b,c,d}, ".") then return end
			local t,u,v,w = data:byte(n+5, n+8)
			return peer, math.min(22, ((t*256+u)*256+v)*256+w)
		end

		function poll_host(label, now)
			local owner = string.char(#label) .. label .. string.char(5) .. "local" .. string.char(0)
			if pending and now > sent then
				local single, expiry, conflict = nil, 0, false
				for i = 1, 16 do
					local data, peer, port = pending:recvfrom(1500)
					if not data then break end
					local ip, ttl = answer(data, peer, port, owner)
					if ip then
						if single and single ~= ip then conflict = true end
						single, expiry = ip, sent + ttl
					end
				end
				pending:close()
				pending = nil
				if conflict then
					address, validUntil = "", 0
				elseif single then
					address, validUntil = single, expiry
				end
			end
			if now >= nextQuery or now < sent then
				if pending then pending:close() end
				if now < sent then validUntil = 0 end
				pending = nixio.socket("inet", "dgram")
				sent, nextQuery = now, now + 10
				if pending then
					assert(pending:setblocking(false))
					local query = string.char(0,0,0,0,0,1,0,0,0,0,0,0) .. owner .. string.char(0,1,128,1)
					pending:sendto(query, multicast, 5353)
				end
			end
			return now < validUntil and address or ""
		end
	`);
	return vm;
}

function refreshAddress() {
	if (!DETAIL_HOST)
		return;

	let now = time();
	if (now < retryAt)
		return;

	try {
		if (!resolver)
			resolver = mdnsResolver();
		detailAddress = resolver.invoke('poll_host', split(DETAIL_HOST, '.')[0], now);
	}
	catch (e) {
		// A resolver failure must not stop whole-network telemetry or reuse an old address.
		resolver = null;
		detailAddress = '';
		retryAt = now + 30;
	}
}
const DETAIL_CLIENT_ID = ROUTE_DETAIL_ID;
const FIXTURE_PATH = ROUTE_FIXTURE;

const AUTH_PATH = MODE == 'probe' ? '/tmp/ano/route-sampler-probe-auth.conf' : '/tmp/ano/route-sampler-auth.conf';
const MAX_RESPONSE_BYTES = 1048576;
const MAX_LOG_EVENT_BYTES = 850;
const MAX_CONNECTIONS = 256;
const MAX_DETAIL_EVENTS_PER_MINUTE = 50;
const POLL_INTERVAL_MS = 1000;
const SUMMARY_INTERVAL_SECONDS = 60;

let state = {};
let windowStartedAt = time();
let nextSummaryAt = windowStartedAt + SUMMARY_INTERVAL_SECONDS;
let detailEventsInWindow = 0;
let detailSuppressedIds = {};
let pollSuccesses = 0;
let pollErrors = 0;
let detailEventsSuppressed = 0;
let oversizedEventsDropped = 0;
let truncatedRecords = 0;
let lastSuccessAt = null;
let uploadsByOutcome = {};
let downloadsByOutcome = {};
let activeByNetwork = {};
let uploadsByNetwork = {};
let downloadsByNetwork = {};
let detailUploadsByOutcome = {};
let detailDownloadsByOutcome = {};
let detailUploadsByNetwork = {};
let detailDownloadsByNetwork = {};
let curlCommand = null;
let authFileCreated = false;
let isShuttingDown = false;
let emitSummary;

function emit(event) {
	let line = sprintf('%J', event);
	let size = length(line);

	if (size > MAX_LOG_EVENT_BYTES) {
		oversizedEventsDropped++;
		let originalEvent = type(event.event) == 'string' ? event.event : 'unknown';

		if (length(originalEvent) > 48)
			originalEvent = substr(originalEvent, 0, 48);

		line = sprintf('%J', {
			event: 'route_sampler_event_dropped',
			reason: 'oversize',
			original_event: originalEvent,
			original_length: size
		});
	}

	if (MODE == 'test' || MODE == 'probe')
		print(line, '\n');
	else
		log.ulog(log.LOG_INFO, '%s', line);
}

function boundedString(value, maxLength) {
	if (type(value) != 'string')
		return '';

	if (length(value) <= maxLength)
		return value;

	let result = substr(value, 0, maxLength);
	let index = length(result) - 1;

	while (index >= 0) {
		let byte = ord(substr(result, index, 1));

		if (byte < 0x80 || byte > 0xbf)
			break;

		index--;
	}

	if (index < 0)
		return '';

	let lead = ord(substr(result, index, 1));
	let expected = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc2 ? 2 : 1;

	return length(result) - index < expected ? substr(result, 0, index) : result;
}

function boundedScalar(value, maxLength) {
	if (type(value) == 'int' || type(value) == 'double')
		return boundedString(sprintf('%s', value), maxLength);

	return boundedString(value, maxLength);
}

function boundedArray(value, maxItems, maxLength) {
	let result = [];

	if (type(value) != 'array')
		return result;

	for (let item in value) {
		if (length(result) >= maxItems)
			break;

		if (type(item) == 'string')
			push(result, boundedString(item, maxLength));
	}

	return result;
}

function arrayTruncated(value, maxItems, maxLength) {
	if (type(value) != 'array')
		return false;

	if (length(value) > maxItems)
		return true;

	for (let item in value) {
		if (type(item) != 'string' || length(item) > maxLength)
			return true;
	}

	return false;
}

function addCount(bucket, key, amount) {
	bucket[key] = (bucket[key] ?? 0) + amount;
}

function readText(path) {
	let file = fs.open(path, 'r');

	if (!file)
		return null;

	let value = file.read('all');
	file.close();
	return value;
}

function yamlScalar(text, key) {
	let prefix = key + ':';

	for (let line in split(text, '\n')) {
		let current = trim(line);

		if (substr(current, 0, length(prefix)) != prefix)
			continue;

		let value = trim(substr(current, length(prefix)));
		let first = substr(value, 0, 1);
		let last = substr(value, length(value) - 1, 1);

		if ((first == '"' && last == '"') || (first == "'" && last == "'"))
			value = substr(value, 1, length(value) - 2);

		return value;
	}

	return null;
}

function curlConfigEscape(value) {
	let escaped = '';

	for (let i = 0; i < length(value); i++) {
		let ch = substr(value, i, 1);

		if (ch == '\n' || ch == '\r')
			return null;

		if (ch == '\\' || ch == '"')
			escaped += '\\';

		escaped += ch;
	}

	return escaped;
}

function prepareApi() {
	fs.unlink(AUTH_PATH);
	let text = readText(CONFIG_PATH);

	if (!text)
		die('running Mihomo config is unavailable');

	let secret = yamlScalar(text, 'secret');
	let controller = yamlScalar(text, 'external-controller');

	if (!secret)
		die('Mihomo controller secret is missing');

	let portMatch = controller ? match(controller, /:([0-9]+)$/) : null;
	let port = portMatch ? portMatch[1] : '9090';

	if (!match(port, /^[0-9]+$/))
		die('Mihomo controller port is invalid');

	let safeSecret = curlConfigEscape(secret);

	if (safeSecret == null)
		die('Mihomo controller secret contains unsupported characters');

	let auth = fs.open(AUTH_PATH, 'w', 0o600);

	if (!auth)
		die('cannot create temporary controller credential file');

	auth.write('header = "Authorization: Bearer ' + safeSecret + '"\n');
	auth.close();
	fs.chmod(AUTH_PATH, 0o600);
	authFileCreated = true;
	curlCommand = '/usr/bin/curl --silent --show-error --fail --max-time 2 --max-filesize ' +
		MAX_RESPONSE_BYTES + ' --config ' + AUTH_PATH + ' http://127.0.0.1:' + port + '/connections';
}

function getFixture() {
	let file = fs.open(FIXTURE_PATH, 'r');

	if (!file)
		return null;

	let result = json(file);
	file.close();
	return result;
}

function getLiveSnapshot() {
	let process = fs.popen(curlCommand, 'r');

	if (!process)
		return null;

	let result = null;

	try {
		result = json(process);
	}
	catch (e) {
		result = null;
	}

	let status = process.close();

	if (status != 0 || type(result) != 'object' || type(result.connections) != 'array')
		return null;

	return result;
}

function routeOutcome(connection) {
	let chains = connection.chains;

	if (type(chains) != 'array' || !length(chains))
		return 'unknown';

	let isDirect = false;
	let isRejected = false;

	for (let chain in chains) {
		if (chain == 'DIRECT')
			isDirect = true;
		else if (chain == 'REJECT' || chain == 'BLOCK')
			isRejected = true;
	}

	if (isRejected)
		return 'reject';

	return isDirect ? 'direct' : 'proxy';
}

function selectConnections(connections) {
	let selected = [];
	let selectedIds = {};

	if (detailAddress) {
		for (let connection in connections) {
			if (length(selected) >= MAX_CONNECTIONS)
				break;

			if (type(connection) != 'object' || type(connection.metadata) != 'object')
				continue;

			if (connection.metadata.sourceIP == detailAddress && type(connection.id) == 'string') {
				push(selected, connection);
				selectedIds[connection.id] = true;
			}
		}
	}

	for (let connection in connections) {
		if (length(selected) >= MAX_CONNECTIONS)
			break;

		if (type(connection) != 'object' || type(connection.id) != 'string' || selectedIds[connection.id])
			continue;

		push(selected, connection);
		selectedIds[connection.id] = true;
	}

	return selected;
}

function routeEvent(connection, outcome, observedAt) {
	let metadata = connection.metadata ?? {};
	let host = metadata.host ?? metadata.destinationIP ?? '';
	let chains = boundedArray(connection.chains, 4, 32);
	let providerChains = boundedArray(connection.providerChains, 2, 24);
	let chainsTruncated = arrayTruncated(connection.chains, 4, 32);
	let providerChainsTruncated = arrayTruncated(connection.providerChains, 2, 24);

	return {
		event: 'route_flow_observed',
		observed_at_epoch: observedAt,
		connection_started_at: boundedString(connection.start ?? '', 48),
		client_id: DETAIL_CLIENT_ID,
		protocol: boundedString(metadata.network ?? 'other', 8),
		connection_type: boundedString(metadata.type ?? 'unknown', 24),
		destination: boundedString(host, 80),
		destination_port: boundedScalar(metadata.destinationPort ?? '', 12),
		route_outcome: outcome,
		rule_type: boundedString(connection.rule ?? 'unknown', 48),
		rule_payload: boundedString(connection.rulePayload ?? '', 64),
		chains,
		chains_truncated: chainsTruncated,
		provider_chains: providerChains,
		provider_chains_truncated: providerChainsTruncated
	};
}

function incrementBytes(bucket, outcome, current, previous) {
	let delta = current - previous;

	if (delta > 0)
		addCount(bucket, outcome, delta);
}

function processSnapshot(snapshot) {
	let now = time();
	let allConnections = snapshot.connections;
	let selected = selectConnections(allConnections);
	let nextState = {};
	let sampledCounts = { direct: 0, proxy: 0, reject: 0, unknown: 0 };
	let sampledByNetwork = { tcp: 0, udp: 0, other: 0 };
	let detailClientActive = 0;
	let detailClientSampled = 0;
	let detailClientCounts = { direct: 0, proxy: 0, reject: 0, unknown: 0 };
	let detailClientByNetwork = { tcp: 0, udp: 0, other: 0 };
	let truncated = length(allConnections) - length(selected);
	truncatedRecords += truncated;

	if (detailAddress) {
		for (let connection in allConnections) {
			if (type(connection) == 'object' && type(connection.metadata) == 'object' &&
			    connection.metadata.sourceIP == detailAddress)
				detailClientActive++;
		}
	}

	for (let connection in selected) {
		let id = connection.id;
		let metadata = connection.metadata ?? {};
		let outcome = routeOutcome(connection);
		let network = metadata.network == 'tcp' || metadata.network == 'udp' ? metadata.network : 'other';
		let previous = state[id];
		let uploaded = type(connection.upload) == 'int' || type(connection.upload) == 'double' ? connection.upload : 0;
		let downloaded = type(connection.download) == 'int' || type(connection.download) == 'double' ? connection.download : 0;

		addCount(sampledCounts, outcome, 1);
		addCount(sampledByNetwork, network, 1);
		let isDetailClient = detailAddress && metadata.sourceIP == detailAddress;

		if (isDetailClient) {
			detailClientSampled++;
			addCount(detailClientCounts, outcome, 1);
			addCount(detailClientByNetwork, network, 1);
		}

		if (!previous) {
			previous = { upload: uploaded, download: downloaded, detail_logged: false };
		}
		else {
			incrementBytes(uploadsByOutcome, outcome, uploaded, previous.upload ?? 0);
			incrementBytes(downloadsByOutcome, outcome, downloaded, previous.download ?? 0);
			incrementBytes(uploadsByNetwork, network, uploaded, previous.upload ?? 0);
			incrementBytes(downloadsByNetwork, network, downloaded, previous.download ?? 0);

			if (isDetailClient && previous.detail == detailAddress) {
				incrementBytes(detailUploadsByOutcome, outcome, uploaded, previous.upload ?? 0);
				incrementBytes(detailDownloadsByOutcome, outcome, downloaded, previous.download ?? 0);
				incrementBytes(detailUploadsByNetwork, network, uploaded, previous.upload ?? 0);
				incrementBytes(detailDownloadsByNetwork, network, downloaded, previous.download ?? 0);
			}
		}

		let detailLogged = isDetailClient && previous.detail == detailAddress && previous.detail_logged;

		if (isDetailClient && !detailLogged) {
			if (detailEventsInWindow < MAX_DETAIL_EVENTS_PER_MINUTE) {
				emit(routeEvent(connection, outcome, now));
				detailEventsInWindow++;
				detailLogged = true;
			}
			else {
				if (!detailSuppressedIds[id]) {
					detailEventsSuppressed++;
					detailSuppressedIds[id] = true;
				}
			}
		}

		nextState[id] = {
			outcome,
			network,
			upload: uploaded,
			download: downloaded,
			detail: isDetailClient ? detailAddress : '',
			detail_logged: detailLogged
		};
	}

	state = nextState;
	activeByNetwork = sampledByNetwork;
	lastSuccessAt = now;
	pollSuccesses++;

	if (MODE == 'test' || MODE == 'probe') {
		emitSummary(now, length(allConnections), length(selected), sampledCounts, truncated, true,
			detailClientActive, detailClientSampled, detailClientCounts, detailClientByNetwork);
		return;
	}

	if (now >= nextSummaryAt)
		emitSummary(now, length(allConnections), length(selected), sampledCounts, truncated, true,
			detailClientActive, detailClientSampled, detailClientCounts, detailClientByNetwork);
}

	emitSummary = function(now, activeTotal, activeSampled, sampledCounts, truncated, snapshotFresh,
			     detailClientActive, detailClientSampled, detailClientCounts, detailClientByNetwork) {
	let currentErrors = pollErrors;
	let age = lastSuccessAt == null ? null : now - lastSuccessAt;

	let summary = {
		event: 'route_sampler_summary',
		observed_at_epoch: now,
		window_seconds: now - windowStartedAt,
		polls_ok: pollSuccesses,
		polls_error: currentErrors,
		last_success_age_seconds: age,
		snapshot_fresh: snapshotFresh,
		active_connections: snapshotFresh ? activeTotal : null,
		sampled_connections: snapshotFresh ? activeSampled : null,
		sampled_by_outcome: snapshotFresh ? sampledCounts : null,
		sampled_by_network: snapshotFresh ? activeByNetwork : null,
		connections_truncated_this_sample: truncated,
		connections_truncated_window_total: truncatedRecords,
		detailed_events_suppressed: detailEventsSuppressed,
		events_dropped_oversize: oversizedEventsDropped
	};

	if (DETAIL_HOST && !detailAddress)
		summary.detail_client_resolved = false;

	if (detailAddress) {
		summary.detail_client_active_connections = snapshotFresh ? detailClientActive : null;
		summary.detail_client_sampled_connections = snapshotFresh ? detailClientSampled : null;
		summary.detail_client_unobserved_connections = snapshotFresh ? detailClientActive - detailClientSampled : null;
		summary.detail_client_sampled_by_outcome = snapshotFresh ? detailClientCounts : null;
		summary.detail_client_sampled_by_network = snapshotFresh ? detailClientByNetwork : null;
	}

	emit(summary);
	emit({
		event: 'route_sampler_traffic_summary',
		observed_at_epoch: now,
		window_seconds: now - windowStartedAt,
		upload_bytes_delta_by_outcome: uploadsByOutcome,
		download_bytes_delta_by_outcome: downloadsByOutcome,
		upload_bytes_delta_by_network: uploadsByNetwork,
		download_bytes_delta_by_network: downloadsByNetwork,
		detail_client_upload_bytes_delta_by_outcome: detailAddress ? detailUploadsByOutcome : null,
		detail_client_download_bytes_delta_by_outcome: detailAddress ? detailDownloadsByOutcome : null,
		detail_client_upload_bytes_delta_by_network: detailAddress ? detailUploadsByNetwork : null,
		detail_client_download_bytes_delta_by_network: detailAddress ? detailDownloadsByNetwork : null
	});

	windowStartedAt = now;
	nextSummaryAt = now + SUMMARY_INTERVAL_SECONDS;
	detailEventsInWindow = 0;
	detailSuppressedIds = {};
	pollSuccesses = 0;
	pollErrors = 0;
	detailEventsSuppressed = 0;
	oversizedEventsDropped = 0;
	truncatedRecords = 0;
	uploadsByOutcome = {};
	downloadsByOutcome = {};
	uploadsByNetwork = {};
	downloadsByNetwork = {};
	detailUploadsByOutcome = {};
	detailDownloadsByOutcome = {};
	detailUploadsByNetwork = {};
	detailDownloadsByNetwork = {};
	};

function poll() {
	refreshAddress();
	let snapshot = null;

	try {
		snapshot = MODE == 'test' ? getFixture() : getLiveSnapshot();
	}
	catch (e) {
		snapshot = null;
	}

	if (!snapshot || type(snapshot) != 'object' || type(snapshot.connections) != 'array') {
		pollErrors++;
		let now = time();

		if (MODE == 'test')
			emit({ event: 'route_sampler_poll', result: 'error' });
		else if (now >= nextSummaryAt)
			emitSummary(now, null, null, null, null, false, null, null, null, null);

		return;
	}

	processSnapshot(snapshot);
}

function runFixture() {
	let fixture = getFixture();

	if (type(fixture) != 'object') {
		emit({ event: 'route_sampler_poll', result: 'error' });
		return;
	}

	let snapshots = type(fixture.snapshots) == 'array' ? fixture.snapshots : [fixture];

	for (let snapshot in snapshots) {
		if (DETAIL_HOST)
			detailAddress = snapshot.resolved_client ?? '';
		processSnapshot(snapshot);
	}
}

function shutdown() {
	if (isShuttingDown)
		return;

	isShuttingDown = true;

	if (authFileCreated)
		fs.unlink(AUTH_PATH);

	uloop.done();
}

if (DETAIL_HOST && (!match(DETAIL_HOST, /^[a-zA-Z0-9-]{1,63}\.local$/) || ROUTE_DETAIL_IP))
	die('choose one valid route client name or address');

function resolveOnce() {
	refreshAddress();
	sleep(1200);
	refreshAddress();
}

if (MODE == 'resolve') {
	resolveOnce();
	print(detailAddress ? 'resolved' : 'unavailable', '\n');
}
else if (MODE == 'test') {
	try {
		runFixture();
	}
	catch (e) {
		emit({ event: 'route_sampler_poll', result: 'error' });
	}
}
else if (MODE == 'probe') {
	try {
		if (DETAIL_HOST)
			resolveOnce();
		prepareApi();
		poll();
	}
	catch (e) {
		emit({ event: 'route_sampler_poll', result: 'error' });
	}
	if (authFileCreated)
		fs.unlink(AUTH_PATH);
}
else {
	if (!DETAIL_CLIENT_ID || !match(DETAIL_CLIENT_ID, /^[A-Za-z0-9_-]{1,32}$/))
		die('route detail client label is invalid');

	prepareApi();
	log.ulog_open(log.ULOG_SYSLOG, log.LOG_DAEMON, 'ano-route-sampler');
	emit({ event: 'route_sampler_started', interval_ms: POLL_INTERVAL_MS, max_connections: MAX_CONNECTIONS, detail_filter_enabled: !!(DETAIL_HOST || detailAddress) });
	poll();

	if (uloop.init() == null)
		die('cannot initialize uloop');

	uloop.signal('SIGTERM', shutdown);
	uloop.signal('SIGINT', shutdown);
	uloop.interval(POLL_INTERVAL_MS, poll);
	uloop.run();
	shutdown();
}
