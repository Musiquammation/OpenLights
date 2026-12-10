# Sourced by the other scripts: normalizes "-debug", "--debug" and "debug" into "debug".
normalize_arg() {
	local a="$1"
	a="${a#--}"
	a="${a#-}"
	echo "$a"
}
