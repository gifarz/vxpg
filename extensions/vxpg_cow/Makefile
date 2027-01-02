MODULE_big = vxpg_cow
OBJS = vxpg_cow.o
EXTENSION = vxpg_cow
DATA = vxpg_cow--0.1.sql
PG_CPPFLAGS = -Wall -Wextra -Werror
SHLIB_LINK = -lcrypto
PGFILEDESC = "vxpg_cow - Virtax CoW shared_buffers hint-bit/VM/index scrubber & post-fork PRNG/OpenSSL reseed"

PG_CONFIG = pg_config
PGXS := $(shell $(PG_CONFIG) --pgxs)
include $(PGXS)
