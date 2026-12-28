cmake_minimum_required(VERSION 3.18)
project(pocket_ui_sim LANGUAGES C CXX ASM)
set(CMAKE_CXX_STANDARD 17)
get_filename_component(POCKET_ROOT "${CMAKE_CURRENT_LIST_DIR}/../.." ABSOLUTE)
set(LV_BUILD_CONF_PATH "${CMAKE_CURRENT_LIST_DIR}/lv_conf.h" CACHE PATH "" FORCE)
set(CONFIG_LV_BUILD_DEMOS OFF CACHE BOOL "" FORCE)
set(CONFIG_LV_BUILD_EXAMPLES OFF CACHE BOOL "" FORCE)
set(CONFIG_LV_USE_THORVG_INTERNAL OFF CACHE BOOL "" FORCE)
set(POCKET_LVGL "${POCKET_ROOT}/managed_components/lvgl__lvgl" CACHE PATH "LVGL 9.5 source")
add_subdirectory("${POCKET_LVGL}" lvgl)
set(POCKET_BOARD "${POCKET_ROOT}/main/boards/custom-esp32-nodemcu-pocket-ai")

function(pocket_sim name)
    add_executable(${name} ${ARGN})
    target_include_directories(${name} PRIVATE "${POCKET_BOARD}")
    target_link_libraries(${name} PRIVATE lvgl::lvgl)
    if(NOT MSVC)
        target_compile_options(${name} PRIVATE -Wall -Wextra -Werror -UNDEBUG)
    endif()
endfunction()

pocket_sim(pocket_costume_sim costumes.cpp "${POCKET_BOARD}/face_renderer.cc"
    "${POCKET_BOARD}/costume_renderer.cc")
# The full simulator also needs the firmware font, fetched by the first build.
set(POCKET_FONT
    "${POCKET_ROOT}/managed_components/78__xiaozhi-fonts/src/font_noto_sans_basic_16_4.c")
if(EXISTS "${POCKET_FONT}")
    pocket_sim(pocket_ui_sim main.cpp "${POCKET_BOARD}/face_renderer.cc"
        "${POCKET_BOARD}/clock_renderer.cc" "${POCKET_BOARD}/clock_digits.c"
        "${POCKET_BOARD}/panel_diagnostics.cc" "${POCKET_FONT}")
endif()
