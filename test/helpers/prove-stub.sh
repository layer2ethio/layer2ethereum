#!/bin/sh
# Stand-in for cargo-zisk-dev in the worker test. Makes no proof and says so.
case "$1" in
  prove) shift; while [ $# -gt 0 ]; do case "$1" in -o) out="$2";; -i) in="$2";; esac; shift; done; grep -q FAIL "$in" && exit 3; echo stub > "$out";;
  export-solidity-calldata) shift; while [ $# -gt 0 ]; do [ "$1" = -o ] && echo '{"stub":true,"note":"not a proof"}' > "$2"; shift; done;;
esac
