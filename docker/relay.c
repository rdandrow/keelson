/*
 * The relay in the agent's container (plan step 1.5, docs/architecture.md, "Network").
 * `gh` talks to GitHub through a Unix socket and to nothing else, and the keeper is on
 * another container, so this listens on a socket and passes each connection on to the
 * keeper's broker, byte for byte. It reads nothing and decides nothing: the broker does.
 *
 * It is the container's first process, in place of the `sleep` that only waited, so it
 * also keeps the container running: when it can't listen it says why and waits all the
 * same. Until plan step 3.6 it runs as the image's own user.
 *
 * Usage: relay <socket path> <host> <port>
 * Built static by docker/project.Dockerfile, for the image's platform.
 */
#include <errno.h>
#include <netdb.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <unistd.h>

static int say(const char *what)
{
	fprintf(stderr, "keelson relay: %s: %s\n", what, strerror(errno));
	return -1;
}

static int listen_at(const char *path)
{
	struct sockaddr_un address = { .sun_family = AF_UNIX };
	int fd;

	if (strlen(path) >= sizeof address.sun_path) {
		errno = ENAMETOOLONG;
		return say(path);
	}
	strcpy(address.sun_path, path);
	fd = socket(AF_UNIX, SOCK_STREAM, 0);
	if (fd < 0)
		return say("socket");
	/* One left by this container's last start. */
	unlink(path);
	if (bind(fd, (struct sockaddr *)&address, sizeof address) < 0 || listen(fd, 16) < 0) {
		say(path);
		close(fd);
		return -1;
	}
	/* Whichever user the agent's commands run as may use it. */
	chmod(path, 0666);
	return fd;
}

static int connect_to(const char *host, const char *port)
{
	struct addrinfo hints = { .ai_socktype = SOCK_STREAM }, *found, *a;
	int fd = -1;

	if (getaddrinfo(host, port, &hints, &found) != 0)
		return -1;
	for (a = found; a != NULL; a = a->ai_next) {
		fd = socket(a->ai_family, a->ai_socktype, a->ai_protocol);
		if (fd < 0)
			continue;
		if (connect(fd, a->ai_addr, a->ai_addrlen) == 0)
			break;
		close(fd);
		fd = -1;
	}
	freeaddrinfo(found);
	return fd;
}

/* Writes all of it, or returns -1. */
static int send_all(int fd, const char *bytes, ssize_t length)
{
	while (length > 0) {
		ssize_t n = write(fd, bytes, (size_t)length);
		if (n < 0) {
			if (errno == EINTR)
				continue;
			return -1;
		}
		bytes += n;
		length -= n;
	}
	return 0;
}

/* Copies each way until both sides have ended, or either fails. */
static void pass(int a, int b)
{
	struct pollfd fds[2] = { { .fd = a, .events = POLLIN }, { .fd = b, .events = POLLIN } };
	int side[2] = { a, b };
	char buffer[65536];
	int open_sides = 2;

	while (open_sides > 0) {
		if (poll(fds, 2, -1) < 0) {
			if (errno == EINTR)
				continue;
			return;
		}
		for (int i = 0; i < 2; i++) {
			/* The other side, which is written to after it has stopped being read too. */
			int to = side[1 - i];
			ssize_t n;

			if (fds[i].fd < 0 || fds[i].revents == 0)
				continue;
			n = read(fds[i].fd, buffer, sizeof buffer);
			if (n < 0 && errno == EINTR)
				continue;
			if (n < 0)
				return;
			if (n == 0) {
				/* This side has said all it will: tell the other, and keep its answer coming. */
				shutdown(to, SHUT_WR);
				fds[i].fd = -1;
				open_sides--;
				continue;
			}
			if (send_all(to, buffer, n) < 0)
				return;
		}
	}
}

int main(int argc, char **argv)
{
	struct sigaction ignore = { .sa_handler = SIG_IGN, .sa_flags = SA_NOCLDWAIT };
	int listener;

	if (argc != 4) {
		fprintf(stderr, "usage: relay <socket path> <host> <port>\n");
		return 2;
	}
	sigaction(SIGPIPE, &ignore, NULL);
	/* A connection's process leaves nothing behind when it ends. */
	sigaction(SIGCHLD, &ignore, NULL);

	listener = listen_at(argv[1]);
	if (listener < 0) {
		fprintf(stderr, "keelson relay: gh can't reach GitHub from this container\n");
		for (;;)
			pause();
	}
	for (;;) {
		int from = accept(listener, NULL, NULL);

		if (from < 0) {
			if (errno != EINTR && errno != ECONNABORTED)
				sleep(1);
			continue;
		}
		if (fork() == 0) {
			int to;

			close(listener);
			to = connect_to(argv[2], argv[3]);
			if (to >= 0)
				pass(from, to);
			_exit(0);
		}
		close(from);
	}
}
