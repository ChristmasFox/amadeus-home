#!/bin/busybox sh
# A static shell starts with either the gateway's private glibc path or
# the clean environment used by the agent's exec tool.
unset LD_LIBRARY_PATH
case "${0##*/}" in
  ffmpeg|ffprobe) exec "/usr/libexec/amadeus/${0##*/}.real" "$@" ;;
  *) exit 127 ;;
esac
