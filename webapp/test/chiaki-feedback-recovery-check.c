// SPDX-License-Identifier: LicenseRef-AGPL-3.0-only-OpenSSL
//
// The actual native feedback sender, Takion and GKCrypt run up to the socket
// send boundary. The socket substitute rejects selected history datagrams and
// checks the bytes admitted on retries using fixed fixture-only peer keys.
#include <chiaki/feedbacksender.h>
#include <chiaki/session.h>
#include <chiaki/time.h>

#include <arpa/inet.h>
#include <assert.h>
#include <errno.h>
#include <pthread.h>
#include <stdio.h>
#include <string.h>
#include <time.h>
#include <sys/types.h>

typedef struct attempt_t
{
	ChiakiSeqNum16 seq;
	uint8_t payload[CHIAKI_FEEDBACK_HISTORY_PACKET_BUF_SIZE];
	size_t size;
	uint64_t at_ms;
	uint32_t key_pos;
} Attempt;

static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t changed = PTHREAD_COND_INITIALIZER;
static Attempt attempts[8];
static size_t count;
static unsigned int failures;
static bool terminal;
static bool block_send;

static ChiakiGKCrypt peer_crypt;

ssize_t chiaki_feedback_test_send(int sock, const void *data, size_t size, int flags)
{
	(void)sock;
	(void)flags;
	const uint8_t *bytes = data;
	if(bytes[0] != 1) // Takion feedback history
		return (ssize_t)size;

	const size_t header_size = 12;
	assert(size > header_size);
	pthread_mutex_lock(&lock);
	assert(count < sizeof(attempts) / sizeof(attempts[0]));
	Attempt *attempt = &attempts[count++];
	uint16_t seq;
	uint32_t key_pos;
	memcpy(&seq, bytes + 1, sizeof(seq));
	memcpy(&key_pos, bytes + 4, sizeof(key_pos));
	attempt->seq = ntohs(seq);
	attempt->key_pos = ntohl(key_pos);
	attempt->size = size - header_size;
	attempt->at_ms = chiaki_time_now_monotonic_ms();
	assert(attempt->size <= sizeof(attempt->payload));

	uint8_t authenticated[CHIAKI_FEEDBACK_HISTORY_PACKET_BUF_SIZE + 12];
	uint8_t tag[CHIAKI_GKCRYPT_GMAC_SIZE];
	memcpy(authenticated, bytes, size);
	memset(authenticated + 8, 0, sizeof(tag));
	assert(chiaki_gkcrypt_gmac(&peer_crypt, attempt->key_pos, authenticated, size, tag) == CHIAKI_ERR_SUCCESS);
	assert(memcmp(tag, bytes + 8, sizeof(tag)) == 0);
	memcpy(attempt->payload, bytes + header_size, attempt->size);
	assert(chiaki_gkcrypt_decrypt(&peer_crypt, attempt->key_pos + CHIAKI_GKCRYPT_BLOCK_SIZE,
			attempt->payload, attempt->size) == CHIAKI_ERR_SUCCESS);

	ssize_t result = (ssize_t)size;
	if(failures)
	{
		failures--;
		errno = EIO;
		result = -1;
	}
	pthread_cond_signal(&changed);
	while(block_send)
		assert(pthread_cond_wait(&changed, &lock) == 0);
	pthread_mutex_unlock(&lock);
	return result;
}

static void failed(void *unused)
{
	(void)unused;
	pthread_mutex_lock(&lock);
	terminal = true;
	pthread_cond_signal(&changed);
	pthread_mutex_unlock(&lock);
}

static void wait_for_attempts(size_t expected, bool require_terminal)
{
	struct timespec deadline;
	assert(clock_gettime(CLOCK_REALTIME, &deadline) == 0);
	deadline.tv_sec += 3;
	pthread_mutex_lock(&lock);
	while(count < expected || (require_terminal && !terminal))
		assert(pthread_cond_timedwait(&changed, &lock, &deadline) == 0);
	pthread_mutex_unlock(&lock);
}

static void submit(ChiakiFeedbackSender *sender, uint64_t buttons)
{
	ChiakiControllerState state;
	chiaki_controller_state_set_idle(&state);
	state.buttons = buttons;
	assert(chiaki_feedback_sender_set_controller_state(sender, &state) == CHIAKI_ERR_SUCCESS);
}

static void fail_next(unsigned int total)
{
	pthread_mutex_lock(&lock);
	failures = total;
	pthread_mutex_unlock(&lock);
}

static void assert_edge(const Attempt *attempt, uint64_t button, uint8_t value)
{
	ChiakiFeedbackHistoryEvent event;
	assert(chiaki_feedback_history_event_set_button(&event, button, value) == CHIAKI_ERR_SUCCESS);
	assert(attempt->size >= event.len);
	assert(memcmp(attempt->payload, event.buf, event.len) == 0);
}

int main(void)
{
	ChiakiLog log;
	chiaki_log_init(&log, 0, NULL, NULL);
	const uint8_t handshake_key[CHIAKI_HANDSHAKE_KEY_SIZE] = {0};
	const uint8_t ecdh_secret[CHIAKI_ECDH_SECRET_SIZE] = {0};
	ChiakiGKCrypt local_crypt;
	assert(chiaki_gkcrypt_init(&local_crypt, &log, 0, 0, handshake_key, ecdh_secret) == CHIAKI_ERR_SUCCESS);
	assert(chiaki_gkcrypt_init(&peer_crypt, &log, 0, 0, handshake_key, ecdh_secret) == CHIAKI_ERR_SUCCESS);
	ChiakiTakion takion = { .log = &log, .version = 12, .gkcrypt_local = &local_crypt };
	assert(chiaki_mutex_init(&takion.gkcrypt_local_mutex, true) == CHIAKI_ERR_SUCCESS);
	ChiakiFeedbackSender sender;
	const uint64_t button = CHIAKI_CONTROLLER_BUTTON_CROSS;

	assert(chiaki_feedback_sender_init_with_failure_cb(&sender, &takion, failed, NULL) == CHIAKI_ERR_SUCCESS);
	submit(&sender, button);
	wait_for_attempts(1, false);
	fail_next(1);
	submit(&sender, 0);
	// No later input is required to retry the final release.
	wait_for_attempts(3, false);
	chiaki_feedback_sender_fini(&sender);
	assert(count == 3 && !terminal);
	assert(attempts[0].seq == 0 && attempts[1].seq == 1 && attempts[2].seq == 1);
	assert_edge(&attempts[0], button, 0xff);
	assert_edge(&attempts[1], button, 0);
	assert(attempts[1].size == attempts[2].size);
	assert(memcmp(attempts[1].payload, attempts[2].payload, attempts[1].size) == 0);
	assert(attempts[2].at_ms - attempts[1].at_ms >= 8);
	assert(attempts[2].key_pos > attempts[1].key_pos);
	puts("PASS final release retried without another input, using the same sequence and payload");

	count = 0;
	assert(chiaki_feedback_sender_init_with_failure_cb(&sender, &takion, failed, NULL) == CHIAKI_ERR_SUCCESS);
	submit(&sender, button);
	wait_for_attempts(1, false);
	fail_next(1);
	submit(&sender, 0);
	submit(&sender, CHIAKI_CONTROLLER_BUTTON_MOON);
	wait_for_attempts(4, false);
	chiaki_feedback_sender_fini(&sender);
	assert(count == 4 && !terminal);
	assert(attempts[1].seq == 1 && attempts[2].seq == 1 && attempts[3].seq == 2);
	assert_edge(&attempts[2], button, 0);
	assert_edge(&attempts[3], CHIAKI_CONTROLLER_BUTTON_MOON, 0xff);
	puts("PASS a later edge stays behind the failed release");

	count = 0;
	assert(chiaki_feedback_sender_init_with_failure_cb(&sender, &takion, failed, NULL) == CHIAKI_ERR_SUCCESS);
	submit(&sender, button);
	wait_for_attempts(1, false);
	fail_next(4);
	submit(&sender, 0);
	wait_for_attempts(5, true);
	ChiakiControllerState idle;
	chiaki_controller_state_set_idle(&idle);
	assert(chiaki_feedback_sender_set_controller_state(&sender, &idle) == CHIAKI_ERR_CANCELED);
	chiaki_feedback_sender_fini(&sender);
	assert(count == 5 && sender.history_error == CHIAKI_ERR_NETWORK);
	for(size_t i = 1; i < count; i++)
	{
		assert(attempts[i].seq == 1);
		assert_edge(&attempts[i], button, 0);
		assert(attempts[i].at_ms - attempts[i - 1].at_ms >= 8);
	}
	puts("PASS four failed attempts end the sender and reject further submissions");

	count = 0;
	terminal = false;
	assert(chiaki_feedback_sender_init_with_failure_cb(&sender, &takion, failed, NULL) == CHIAKI_ERR_SUCCESS);
	submit(&sender, 0);
	submit(&sender, CHIAKI_CONTROLLER_BUTTON_MOON);
	wait_for_attempts(1, false);
	chiaki_feedback_sender_fini(&sender);
	assert(count == 1 && !terminal && attempts[0].seq == 0);
	assert_edge(&attempts[0], CHIAKI_CONTROLLER_BUTTON_MOON, 0xff);
	ChiakiFeedbackHistoryEvent fresh;
	assert(chiaki_feedback_history_event_set_button(&fresh, CHIAKI_CONTROLLER_BUTTON_MOON, 0xff) == CHIAKI_ERR_SUCCESS);
	assert(attempts[0].size == fresh.len);
	puts("PASS fresh sender starts with empty history and no replay");

	count = 0;
	block_send = true;
	assert(chiaki_feedback_sender_init_with_failure_cb(&sender, &takion, failed, NULL) == CHIAKI_ERR_SUCCESS);
	submit(&sender, button);
	wait_for_attempts(1, false);
	for(size_t i = 1; i < CHIAKI_FEEDBACK_HISTORY_PACKET_QUEUE_SIZE; i++)
		submit(&sender, i % 2 == 0 ? button : 0);
	idle.buttons = button;
	assert(chiaki_feedback_sender_set_controller_state(&sender, &idle) == CHIAKI_ERR_OVERFLOW);
	pthread_mutex_lock(&lock);
	block_send = false;
	pthread_cond_signal(&changed);
	pthread_mutex_unlock(&lock);
	wait_for_attempts(1, true);
	chiaki_feedback_sender_fini(&sender);
	assert(count == 1 && sender.history_error == CHIAKI_ERR_OVERFLOW);
	puts("PASS queue saturation ends the sender without replacing the in-flight edge");

	chiaki_mutex_fini(&takion.gkcrypt_local_mutex);
	chiaki_gkcrypt_fini(&peer_crypt);
	chiaki_gkcrypt_fini(&local_crypt);
}
