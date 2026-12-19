/*
 * Shade Inactive Windows Reborn
 *
 * Copyright (C) 2026 Binh Nguyen (binhnguyensoft.com)
 *
 * Based on the concept of "Shade Inactive Windows"
 * Originally created by hepaajan (https://github.com/hepaajan/shade-inactive-windows)
 *
 * This program is free software; you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation; either version 3 of the License, or
 * (at your option) any later version.
 */

import Clutter from 'gi://Clutter';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import GObject from 'gi://GObject';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import Cogl from 'gi://Cogl';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const EFFECT_NAME = 'shade-inactive-windows-reborn-binhnguyensoft-com';
const SHADE_PROPERTY = `@effects.${EFFECT_NAME}.shade-value`;

// GNOME 45
const Color = Cogl.Color?.from_string ? Cogl.Color : Clutter.Color;

const PreviewSafeBrightnessEffect = GObject.registerClass({
    Properties: {
        'shade-value': GObject.ParamSpec.double(
            'shade-value', null, null,
            GObject.ParamFlags.READWRITE, -1, 1, 0),
    },
}, 
class PreviewSafeBrightnessEffect extends Clutter.BrightnessContrastEffect {
    get shade_value() {
        return this._shadeValue ?? 0;
    }

    set shade_value(value) {
        this._shadeValue = value;
        this.set_brightness(value);
    }

    vfunc_paint(node, paintContext, flags) {
        const actor = this.get_actor();
        // Prevent window previews from being shaded
        if (actor.is_in_clone_paint()) {
            actor.continue_paint(paintContext);
            return;
        }
        super.vfunc_paint(node, paintContext, flags);
    }
});

const ShadowActor = GObject.registerClass(
class ShadeInactiveWindowsShadow extends Clutter.Actor {
    setSlices(width, height) {
        this.set_size(width, height);
        const s = this.slice;
        const xs = [0, s, width - s, width];
        const ys = [0, s, height - s, height];
        const size = this.texture.get_width();
        const cut = 1 - 1 / size;
        const edge = 1 - 0.5 / size;
        const uv = [0, cut, edge, edge, cut, 0];

        this.tiles = [];
        for (let row = 0; row < 3; row++) {
            for (let col = 0; col < 3; col++) {
                if (row === 1 && col === 1)
                    continue;

                const box = Clutter.ActorBox.new(xs[col], ys[row], xs[col + 1], ys[row + 1]);
                this.tiles.push([box, uv[2 * col], uv[2 * row], uv[2 * col + 1], uv[2 * row + 1]]);
            }
        }
    }

    vfunc_paint_node(root) {
        const {red, green, blue} = this.tint;
        const color = new Color({red, green, blue, alpha: this.get_paint_opacity()});
        const filter = Clutter.ScalingFilter.LINEAR;
        const node = Clutter.TextureNode.new(this.texture, color, filter, filter);
        for (const tile of this.tiles)
            node.add_texture_rectangle(...tile);
        root.add_child(node);
    }
});

export default class ShadeInactiveWindowsExtension extends Extension {
    enable() {
        this._actors = new Map();
        this._signals = [];
        this._focusedActor = null;
        this._windowTracker = Shell.WindowTracker.get_default();
        this._settings = this.getSettings();

        this._initShadow(); 

        this._reloadSettings();

        this._connect(this._settings, 'changed', (_settings, key) => {

            if (key.startsWith('shadow-'))
                return;

            if (key === 'fade-duration') {
                this._duration = this._settings.get_int('fade-duration');
                return;
            }

            this._reloadSettings();
            this._refresh();
        });
        this._connect(global.display, 'notify::focus-window', () => {
            const previous = this._focusedActor;
            this._focusedActor = null;
            if (previous)
                this._updateActor(previous);
            const current = global.display.focus_window?.get_compositor_private();
            if (current)
                this._updateActor(current);
        });
        this._connect(global.window_manager, 'map', (_wm, actor) => {
            this._updateActor(actor);
        });
        this._refresh();
    }

    disable() {
        for (const [object, id] of this._signals)
            object.disconnect(id);
        for (const actor of this._actors.keys())
            this._forgetActor(actor);

        this._signals = null;
        this._actors = null;
        this._focusedActor = null;
        this._settings = null;
        this._windowTracker = null;
        this._excludedApps = null;
        
        this._disconnectShadow();

        this._actorShadow.texture = null;

        this._bindShadowX = this._bindShadowY = null;
        this._actorShadow.destroy();
        this._actorShadow = this._focusActorShadow = this._windowShadow = null;
        this._signalsShadow = this._shadowFrame = this._shadowColor = null;
    }

    _connect(object, signal, callback) {
        this._signals.push([object, object.connect(signal, callback)]);
    }

    _reloadSettings() {
        this._shade = -this._settings.get_int('shade-level') / 100;
        this._duration = this._settings.get_int('fade-duration');
        this._excludedApps = new Set(this._settings.get_strv('excluded-apps').map(id => id.trim().toLowerCase()).filter(Boolean));
    }

    _refresh() {
        this._focusedActor = null;
        for (const actor of global.get_window_actors())
            this._updateActor(actor);
    }

    _shouldShade(window) {
        if (!window)
            return false;
        const type = window.get_window_type();
        if (type !== Meta.WindowType.NORMAL &&
            type !== Meta.WindowType.DIALOG &&
            type !== Meta.WindowType.MODAL_DIALOG)
            return false;
        if (this._excludedApps.size === 0)
            return true;

        const app = this._windowTracker.get_window_app(window);
        return ![app?.get_id(), window.get_wm_class(), window.get_wm_class_instance()]
            .some(id => id && this._excludedApps.has(id.trim().toLowerCase()));
    }

    _updateActor(actor) {
        const window = actor.get_meta_window();
        if (!this._shouldShade(window)) {
            this._forgetActor(actor);
            return;
        }
        const focused = window === global.display.focus_window;
        if (focused)
            this._focusedActor = actor;
        const target = focused ? 0 : this._shade;
        let state = this._actors.get(actor);
        if (!state) {
            const effect = new PreviewSafeBrightnessEffect({enabled: false});
            actor.add_effect_with_name(EFFECT_NAME, effect);
            state = {
                effect,
                target: null,
                destroyId: actor.connect('destroy', () => this._forgetActor(actor)),
            };
            this._actors.set(actor, state);
        }
        if (state.target === target)
            return;
        state.target = target;

        const effect = state.effect;
        
        effect.enabled = true;
        actor.ease_property(SHADE_PROPERTY, target, {
            duration: this._duration,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: () => {
                effect.enabled = target !== 0;
            },
        });
    }

    _forgetActor(actor) {
        if (this._focusedActor === actor)
            this._focusedActor = null;
        const state = this._actors?.get(actor);
        if (!state)
            return;
        this._actors.delete(actor);
        actor.disconnect(state.destroyId);
        actor.remove_transition(SHADE_PROPERTY);
        state.effect.enabled = false;
        actor.remove_effect(state.effect);
    }

    _initShadow() {
        this._signalsShadow = [];

        this._actorShadow = new ShadowActor({reactive: false, visible: false});

        global.window_group.add_child(this._actorShadow);

        this._bindShadowX = new Clutter.BindConstraint({coordinate: Clutter.BindCoordinate.X});
        this._bindShadowY = new Clutter.BindConstraint({coordinate: Clutter.BindCoordinate.Y});
        this._actorShadow.add_constraint(this._bindShadowX);
        this._actorShadow.add_constraint(this._bindShadowY);

        this._connect(this._actorShadow, 'resource-scale-changed', () => {
            if (this._actorShadow.visible)
                this._drawShadow();
            else
                this._shadowFrame = null;
        });
        
        this._connect(global.display, 'notify::focus-window', () => this._focusShadow());
        this._connect(global.display, 'restacked', () => this._syncShadow());
        this._connect(global.window_manager, 'map', () => this._focusShadow());
        this._connect(global.window_manager, 'switch-workspace', () => this._syncShadow());
        this._connect(Main.overview, 'showing', () => this._syncShadow());
        this._connect(Main.overview, 'hidden', () => this._syncShadow());
        this._connect(Main.sessionMode, 'updated', () => this._syncShadow());
        this._connect(this._settings, 'changed', (_settings, key) => {
            if (key.startsWith('shadow-')) {
                this._readShadowSettings();

                if (key === 'shadow-color') {
                    this._actorShadow.tint = this._shadowColor;
                    this._actorShadow.queue_redraw();
                    return;
                }

                if (key === 'shadow-width' || key === 'shadow-radius')
                    this._shadowFrame = null;
                this._syncShadow();
            }
        });
        this._readShadowSettings();
        this._focusShadow();
    }
    
    _drawShadow() {
        const shadow = this._actorShadow;
        const {width, height} = this._shadowFrame;
        const radius = Math.min(this._shadowRadius, width / 2, height / 2);
        const spread = this._shadowWidth;
        const slice = this._shadowPad + radius;
        const pixels = Math.ceil(slice * shadow.get_resource_scale());
        if (shadow.slice !== slice || shadow.spread !== spread || shadow.pixels !== pixels) {
            shadow.texture = this._createShadowTexture(pixels, radius, spread, pixels / slice);
            shadow.slice = slice;
            shadow.spread = spread;
            shadow.pixels = pixels;
        }

        shadow.tint = this._shadowColor;
        shadow.setSlices(width + this._shadowPad * 2, height + this._shadowPad * 2);
        shadow.queue_redraw();
    }

    _createShadowTexture(pixels, radius, spread, scale) {
        const size = pixels + 1;
        const data = new Uint8Array(size * size * 4).fill(255);
        for (let y = 0; y < size; y++) {
            const dy = Math.max(0, pixels - y - 0.5);
            for (let x = 0; x < size; x++) {
                const dx = Math.max(0, pixels - x - 0.5);
                const distance = Math.sqrt(dx * dx + dy * dy) - radius * scale;
                const coverage = Math.min(1, Math.max(0, distance + 0.5));
                const t = Math.min(1, Math.max(0, distance / (spread * scale)));
                data[(y * size + x) * 4 + 3] = Math.round(255 * coverage * (1 - t) ** 3);
            }
        }

        // GNOME 45
        if (!Cogl.Texture2D?.new_from_data) {
            const image = new Clutter.Image();
            image.set_data(data, Cogl.PixelFormat.RGBA_8888, size, size, size * 4);
            return image.get_texture();
        }

        // GNOME 51
        const backend = Clutter.get_default_backend?.() ??
            this._actorShadow.get_context().get_backend();
            
        const context = backend.get_cogl_context();
        
        return Cogl.Texture2D.new_from_data(context, size, size,
            Cogl.PixelFormat.RGBA_8888, size * 4, data);
    }

    _focusShadow() {
        const window = global.display.focus_window;
        const actor = window?.get_compositor_private();
        if (actor && actor === this._focusActorShadow) {
            this._syncShadow();
            return;
        }
        this._disconnectShadow();
        this._windowShadow = window;
        this._focusActorShadow = actor;
        if (actor) {

            this._bindShadowX.set_source(actor);
            this._bindShadowY.set_source(actor);
            this._shadowFrame = null;
            this._connectShadow(window, 'size-changed', () => this._syncShadow(true));
            this._connectShadow(actor, 'notify::width', () => this._syncShadow(true));
            this._connectShadow(actor, 'notify::height', () => this._syncShadow(true));

            for (const signal of ['workspace-changed',
                'notify::minimized', 'notify::fullscreen'])
                this._connectShadow(window, signal, () => this._syncShadow());
            for (const property of ['visible', 'mapped', 'opacity',
                'scale-x', 'scale-y', 'translation-x', 'translation-y'])
                this._connectShadow(actor, `notify::${property}`, () => this._syncShadow());
            this._connectShadow(actor, 'destroy', () => {
                this._disconnectShadow();
                this._focusActorShadow = null;
                this._windowShadow = null;
                this._actorShadow.hide();
            });
        }
        this._syncShadow();
    }

    _syncShadow(updateGeometry = false) {

        const previous = this._shadowFrame;
        if (updateGeometry)
            this._shadowFrame = null;

        const actor = this._focusActorShadow;
        const window = this._windowShadow;
        const parent = actor?.get_parent();
        const types = [Meta.WindowType.NORMAL, Meta.WindowType.DIALOG, Meta.WindowType.MODAL_DIALOG];
        
        
        if (!this._shadowEnabled || !this._shadowWidth || !this._shadowOpacity ||
            !window || !parent || parent !== global.window_group ||
            !actor.visible || !actor.mapped || window.minimized || window.is_fullscreen() ||
            (window.maximized_horizontally && window.maximized_vertically) ||
            !window.located_on_workspace(global.workspace_manager.get_active_workspace()) ||
            !types.includes(window.get_window_type()) || Main.overview.visible ||
            Main.sessionMode.isLocked || actor.scale_x !== 1 || actor.scale_y !== 1 ||
            actor.translation_x !== 0 || actor.translation_y !== 0) {
            this._actorShadow.hide();
            
            return;
        }

        parent.set_child_below_sibling(this._actorShadow, actor);

        if (!this._shadowFrame) {

            const frame = window.get_frame_rect();
            const buffer = window.get_buffer_rect();
            const pad = this._shadowWidth + 2;
            this._shadowFrame = frame;
            this._shadowPad = pad;
            this._bindShadowX.set_offset(frame.x - buffer.x - pad);
            this._bindShadowY.set_offset(frame.y - buffer.y - pad);
 
            if (!previous || frame.width !== previous.width || frame.height !== previous.height)
                this._drawShadow();
   
        }

        this._actorShadow.opacity = Math.round(actor.opacity * this._shadowOpacity);

        this._actorShadow.show();
    }
    
    _readShadowSettings() {
        this._shadowEnabled = this._settings.get_boolean('shadow-enabled');
        this._shadowWidth = this._settings.get_int('shadow-width');
        this._shadowOpacity = this._settings.get_int('shadow-opacity') / 100;
        this._shadowRadius = this._settings.get_int('shadow-radius');

        const [valid, color] = Color.from_string(this._settings.get_string('shadow-color'));
        if (valid) {
            this._shadowColor = color;
        } else {
            this._shadowColor = Color.from_string('#000000')[1];
        }
    }

    _connectShadow(object, signal, callback) {
        this._signalsShadow.push([object, object.connect(signal, callback)]);
    }

    _disconnectShadow() {
        this._bindShadowX.set_source(null);
        this._bindShadowY.set_source(null);

        for (const [object, id] of this._signalsShadow)
            object.disconnect(id);
        this._signalsShadow.length = 0;
    }

}
