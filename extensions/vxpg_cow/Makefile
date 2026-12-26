MODULE_big = vxpg_cow
OBJS = vxpg_cow.o
EXTENSION = vxpg_cow
DATA = vxpg_cow--0.1.sql
PGFILEDESC = "vxpg_cow - Virtax CoW shared_buffers hint-bit scrubber & post-fork PRNG reseed"

PG_CONFIG = pg_config
PGXS := $(shell $(PG_CONFIG) --pgxs)
include $(PGXS)
