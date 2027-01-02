-- complain if script is sourced in psql, rather than via CREATE EXTENSION
\echo Use "CREATE EXTENSION vxpg_cow" to load this file. \quit

CREATE FUNCTION vxpg_scrub_shared_buffers(include_shared boolean DEFAULT true)
RETURNS json
AS 'MODULE_PATHNAME', 'vxpg_scrub_shared_buffers'
LANGUAGE C VOLATILE STRICT;

CREATE FUNCTION vxpg_bump_fork_epoch()
RETURNS bigint
AS 'MODULE_PATHNAME', 'vxpg_bump_fork_epoch'
LANGUAGE C VOLATILE STRICT;

CREATE FUNCTION vxpg_reseed_prng()
RETURNS boolean
AS 'MODULE_PATHNAME', 'vxpg_reseed_prng'
LANGUAGE C VOLATILE STRICT;

CREATE FUNCTION vxpg_cow_stats()
RETURNS json
AS 'MODULE_PATHNAME', 'vxpg_cow_stats'
LANGUAGE C VOLATILE STRICT;

CREATE FUNCTION vxpg_pagemap_reset()
RETURNS boolean
AS 'MODULE_PATHNAME', 'vxpg_pagemap_reset'
LANGUAGE C VOLATILE STRICT;

CREATE FUNCTION vxpg_pagemap_breakdown()
RETURNS json
AS 'MODULE_PATHNAME', 'vxpg_pagemap_breakdown'
LANGUAGE C VOLATILE STRICT;

CREATE FUNCTION vxpg_shared_buffer_vaddrs()
RETURNS json
AS 'MODULE_PATHNAME', 'vxpg_shared_buffer_vaddrs'
LANGUAGE C VOLATILE STRICT;
