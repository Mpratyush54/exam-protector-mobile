# Windows hosts only. When the Android SDK path contains a space, CMake's Ninja
# generator calls clang++.exe through its 8.3 short name (CLANG_~1.EXE). clang
# picks its driver mode from the program name, so it then links as a C driver
# and leaves out libc++, and the app's C++ libraries fail to link with
# undefined std:: and __cxa_* symbols. Forcing the C++ driver for links fixes
# this without replacing the NDK's own linker flags (including the 16 KB
# max-page-size option). It is a no-op where clang++ is already used.
if(CMAKE_HOST_WIN32)
  add_link_options("--driver-mode=g++")
endif()
